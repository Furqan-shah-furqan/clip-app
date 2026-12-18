const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const axios = require("axios");
const { getYtDlpPath, getFfmpegPath, buildYtDlpBaseArgs, resolveYouTubeCookieFile, runCommand } = require("./youtubeDownloader");
const captureError = message => Object.assign(new Error(message), { code: "LIVE_CAPTURE_FAILED" });
const LIVE_ACCESS_ERRORS = new Set(["LIVE_SOURCE_RESTRICTED", "LIVE_AUTH_REQUIRED", "LIVE_ACCESS_BLOCKED"]);

function lookupError(error) {
  const text = String(error?.message || "");
  let code = "LIVE_LOOKUP_FAILED", message = "YouTube live lookup failed. ClipFlow will retry automatically.";
  if (error?.code === "ENOENT" || /no such option|unrecognized arguments/i.test(text)) {
    code = "LIVE_DOWNLOADER_UNAVAILABLE"; message = "The server's YouTube downloader is missing or outdated. Redeploy with the current downloader.";
  } else if (/timed out|ETIMEDOUT/i.test(text)) {
    code = "LIVE_LOOKUP_TIMEOUT"; message = "YouTube live lookup timed out on this server. ClipFlow will retry automatically.";
  } else if (/members.only|join this channel|private video/i.test(text)) {
    code = "LIVE_SOURCE_RESTRICTED"; message = "This YouTube video is private or members-only. ClipFlow will wait for an accessible upload.";
  } else if (/confirm.*not a bot|sign in|login required|cookies.*expired/i.test(text)) {
    code = "LIVE_AUTH_REQUIRED"; message = "YouTube requires sign-in or a bot check before ClipFlow can read this stream.";
  } else if (/403|429|proof of origin|PO Token/i.test(text)) {
    code = "LIVE_ACCESS_BLOCKED"; message = "YouTube blocked this server from reading the live stream.";
  } else if (/no playable|(?:requested )?formats?.*(?:not available|returned)|only images/i.test(text)) {
    code = "LIVE_FORMATS_UNAVAILABLE"; message = "YouTube did not provide a playable video stream to this server.";
  }
  const decisiveLine = text.split(/\r?\n/).filter(line => /ERROR:|Error:/.test(line)).at(-1) || text.split(/\r?\n/).at(-1) || "No error detail";
  const diagnostic = decisiveLine.replace(/https?:\/\/\S+/g, "[URL]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[IP]")
    .replace(/(?:cookie|token|password|authorization)\s*[:=]\s*[^\s,;]+/gi, "[credential]")
    .replace(/[A-Za-z0-9_=-]{24,}/g, "[redacted]").slice(0, 240);
  return Object.assign(new Error(`${message} (${code})`), { code, liveLookupError: true, diagnostic });
}

function mediaFormats(info) {
  return info.formats?.length ? info.formats : info.requested_formats?.length ? info.requested_formats : info.url ? [info] : [];
}

function videoFormats(info) {
  return mediaFormats(info).filter(f => f.url && f.has_drm !== true && f.vcodec !== "none" && f.video_ext !== "none"
    && (f.vcodec || Number(f.height) > 0 || /m3u8/.test(f.protocol || "")));
}

async function liveInfo(url, requireFormats = false) {
  const cookies = resolveYouTubeCookieFile();
  if (requireFormats) {
    const deno = await runCommand("deno", ["--version"], { timeoutMs: 5000 }).catch(() => null);
    console.warn(`[Live source] cookies=${cookies.valid ? "present" : "missing"}; deno=${deno?.stdout?.split(/\r?\n/)[0] || "unavailable"}`);
  }
  const base = {
    targetUrl: url, simulate: true, cookiePath: cookies.valid ? cookies.path : null,
    extraArgs: ["--no-live-from-start", ...(!requireFormats ? ["--ignore-no-formats-error"] : []), "--playlist-items", "1"],
  };
  const parse = stdout => {
    const info = JSON.parse(stdout.trim().split("\n").at(-1));
    if (requireFormats && !videoFormats(info).length) throw new Error("No playable video formats returned by YouTube.");
    return info;
  };
  try {
    const { stdout } = await runCommand(getYtDlpPath(), buildYtDlpBaseArgs(base), { timeoutMs: 45000 });
    return parse(stdout);
  } catch (error) {
    if (/not currently live|not live|does not have any live streams/i.test(error.message)) throw error;
    const failure = lookupError(error);
    console.warn(`[Live source] default: ${failure.code} ${failure.diagnostic}`);
    // Public streams should still work when the configured browser session expires.
    if (/confirm.*not a bot|sign in|403|cookies|formats?.*(?:available|returned)|No playable/i.test(error.message)) {
      try {
        const { stdout } = await runCommand(getYtDlpPath(), buildYtDlpBaseArgs({ ...base, cookiePath: null, playerClient: "android_vr,ios_producer" }), { timeoutMs: 45000 });
        return parse(stdout);
      } catch (fallbackError) {
        const failure = lookupError(fallbackError);
        console.warn(`[Live source] public clients: ${failure.code} ${failure.diagnostic}`);
        throw failure;
      }
    }
    throw failure;
  }
}

async function findChannelLive(channelId) {
  if (!/^UC[\w-]{22}$/.test(channelId)) throw new Error("Invalid creator channel ID.");
  // One videos.list unit verifies candidates from the public page; never spend search.list quota per poll.
  if (process.env.YOUTUBE_API_KEY?.trim()) {
    try {
      const page = await axios.get(`https://www.youtube.com/channel/${channelId}/live`, { timeout: 15000, maxContentLength: 3000000 });
      const ids = [...new Set([...String(page.data).matchAll(/"videoId"\s*:\s*"([\w-]{11})"/g)].map(match => match[1]))].slice(0, 50);
      if (ids.length) {
        const response = await axios.get('https://www.googleapis.com/youtube/v3/videos', { params: { part: 'snippet,liveStreamingDetails', id: ids.join(','), key: process.env.YOUTUBE_API_KEY.trim() }, timeout: 12000 });
        const candidates = (response.data.items || []).filter(video => video.snippet?.channelId === channelId);
        const live = candidates.find(video => video.snippet.liveBroadcastContent === 'live' && !video.liveStreamingDetails?.actualEndTime)
          || candidates.find(video => video.snippet.liveBroadcastContent === 'upcoming');
        if (live) return { id: live.id, channel_id: channelId, title: live.snippet.title, is_live: live.snippet.liveBroadcastContent === 'live', live_status: live.snippet.liveBroadcastContent === 'live' ? 'is_live' : 'is_upcoming' };
        console.info('[CreatorMonitor] Not live API response', JSON.stringify({channelId, response:response.data}));
        if (candidates.length) return null;
      }
    } catch { /* Keep the bounded extractor fallback when the public page or API is unavailable. */ }
  }
  try {
    const info = await verifyLiveOwner(await liveInfo(`https://www.youtube.com/channel/${channelId}/live`), channelId);
    return info.is_live || info.live_status === "is_upcoming" ? info : null;
  } catch (error) {
    if (/not currently live|not live|does not have any live streams/i.test(error.message)) return null;
    throw error.liveLookupError ? error : lookupError(error);
  }
}

async function verifyLiveOwner(info, channelId) {
  if (info.channel_id === channelId) return info;
  // Some extractor responses omit or misreport channel_id. Only the official
  // video resource can authorize correcting that field; never skip ownership.
  const apiKey = (process.env.YOUTUBE_API_KEY || "").trim();
  if (/^[\w-]{11}$/.test(info.id || "") && apiKey) {
    const response = await axios.get("https://www.googleapis.com/youtube/v3/videos", {
      params: { part: "snippet", id: info.id, key: apiKey }, timeout: 12000,
    });
    const snippet = response.data.items?.[0]?.snippet;
    if (snippet?.channelId === channelId) return { ...info, channel_id: channelId, title: snippet.title,
      is_live: snippet.liveBroadcastContent === "live",
      live_status: snippet.liveBroadcastContent === "upcoming" ? "is_upcoming" : info.live_status };
  }
  throw new Error(`Live ownership could not be verified (video=${String(info.id || "missing").slice(0, 32)}, reported=${String(info.channel_id || "missing").slice(0, 32)}, expected=${channelId}).`);
}

function captureStream({ inputUrl, audioUrl, outputPath, durationSec, isCancelled = () => false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(getFfmpegPath(), ["-hide_banner", "-loglevel", "error", "-y",
      "-rw_timeout", "20000000", "-i", inputUrl,
      ...(audioUrl ? ["-rw_timeout", "20000000", "-i", audioUrl] : []),
      "-t", String(durationSec), "-map", "0:v:0", "-map", audioUrl ? "1:a:0" : "0:a:0?",
      // Preserve the source while recording; the clipping pipeline scales and encodes the output once.
      "-c:v", "copy", "-threads", "1",
      "-c:a", "aac", "-movflags", "+faststart", outputPath,
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let settled = false, checking = false, stderr = '';
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout); clearInterval(cancelTimer);
      if (error) {
        // Wait for the child to release its output file before the caller cleans up.
        const fallback = setTimeout(() => reject(error), 2000);
        child.once("close", () => { clearTimeout(fallback); reject(error); });
        try { child.kill("SIGKILL"); } catch { clearTimeout(fallback); reject(error); }
      } else resolve(outputPath);
    };
    const timeout = setTimeout(() => finish(captureError("Live capture timed out. ClipFlow will try the next section.")), (durationSec + 60) * 1000);
    const cancelTimer = setInterval(async () => {
      if (checking || settled) return;
      checking = true;
      try { if (await isCancelled()) finish(new Error("Job cancelled by user")); }
      catch { finish(captureError("Could not verify that live clipping is still enabled.")); }
      finally { checking = false; }
    }, 5000);
    // Drain stderr without exposing signed media URLs or provider credentials.
    child.stderr.on("data", data => { stderr = (stderr + data.toString()).slice(-8000); });
    child.on("error", () => finish(captureError("The live recording tool could not start.")));
    child.on("close", code => finish(code === 0 ? null : captureError(`The live stream could not be recorded. ${lookupError(new Error(stderr)).diagnostic}. Check source access or retry after the stream resumes.`)));
  });
}

async function prepareLiveCapture({ payload, sourceDir, isCancelled, onProgress, testMode = false }) {
  if (await isCancelled()) throw new Error("Job cancelled by user");
  const videoId = testMode ? payload.metadata?.testVideoId : payload.metadata?.liveVideoId;
  const channelId = testMode ? payload.metadata?.testChannelId : payload.metadata?.liveChannelId;
  if (!/^[\w-]{11}$/.test(videoId || "")) throw new Error("Invalid live video ID.");
  const durationSec = testMode ? 60 : Math.max(30, Math.min(300, Number(process.env.LIVE_CAPTURE_SECONDS) || 120));
  await onProgress(5, testMode ? 'Preparing a bounded test excerpt...' : "Connecting to the creator's live stream...");
  const info = await liveInfo(`https://www.youtube.com/watch?v=${videoId}`, true)
    .then(info => verifyLiveOwner(info, channelId))
    .catch(error => {
      if (LIVE_ACCESS_ERRORS.has(error.code)) throw error;
      throw captureError(error.liveLookupError ? error.message : "YouTube could not open or verify this live stream. ClipFlow will try the next section.");
    });
  if ((!testMode && !info.is_live) || info.channel_id !== channelId) throw captureError("This creator is no longer live. Waiting for the next broadcast.");
  // YouTube live HLS may expose video and audio separately. Both inputs are bounded.
  const formats = videoFormats(info);
  const economical = formats.filter(f => (Number(f.height) || 0) <= 720);
  const selected = economical.sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0))[0]
    || formats.sort((a, b) => (Number(a.height) || Infinity) - (Number(b.height) || Infinity))[0];
  if (!selected) throw captureError("YouTube did not provide a recordable live stream.");
  const audio = !selected.acodec || selected.acodec === "none" ? mediaFormats(info).filter(f => f.url && f.has_drm !== true && f.vcodec === "none" && f.acodec !== "none").at(-1) : null;
  if (selected.acodec === "none" && !audio) throw captureError("YouTube did not provide live audio.");
  const mediaUrl = value => {
    const url = new URL(value);
    if (url.protocol !== "https:" || !(url.hostname.endsWith(".googlevideo.com") || url.hostname.endsWith(".youtube.com"))) throw new Error("YouTube returned an unsupported live media address.");
    return url.href;
  };
  const inputUrl = mediaUrl(selected.url), audioUrl = audio ? mediaUrl(audio.url) : null;
  const inputPath = path.join(sourceDir, "live-capture.mp4");
  fs.mkdirSync(sourceDir, { recursive: true });
  await onProgress(8, testMode ? `Recording a ${durationSec}-second test excerpt...` : `Recording a ${durationSec}-second live section...`);
  try {
    await captureStream({ inputUrl, audioUrl, outputPath: inputPath, durationSec, isCancelled });
    return { ...payload, sourceType: "upload", inputPath, sourceUrl: null, videoDurationSec: durationSec,
      metadata: { ...payload.metadata, duration: durationSec } };
  } catch (error) {
    fs.rmSync(inputPath, { force: true });
    throw error;
  }
}

module.exports = { findChannelLive, prepareLiveCapture, captureStream, lookupError, LIVE_ACCESS_ERRORS };
