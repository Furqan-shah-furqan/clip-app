const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { getYtDlpPath, getFfmpegPath, buildYtDlpBaseArgs, resolveYouTubeCookieFile, runCommand } = require("./youtubeDownloader");
const captureError = message => Object.assign(new Error(message), { code: "LIVE_CAPTURE_FAILED" });

async function liveInfo(url) {
  const cookies = resolveYouTubeCookieFile();
  const args = buildYtDlpBaseArgs({
    targetUrl: url, simulate: true, cookiePath: cookies.valid ? cookies.path : null,
    extraArgs: ["--no-live-from-start", "--ignore-no-formats-error", "--playlist-items", "1"],
  });
  const { stdout } = await runCommand(getYtDlpPath(), args, { timeoutMs: 45000 });
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

async function findChannelLive(channelId) {
  if (!/^UC[\w-]{22}$/.test(channelId)) throw new Error("Invalid creator channel ID.");
  try {
    const info = await liveInfo(`https://www.youtube.com/channel/${channelId}/live`);
    if (info.channel_id !== channelId) throw new Error("The live video belongs to another creator.");
    return info.is_live || info.live_status === "is_upcoming" ? info : null;
  } catch (error) {
    if (/not currently live|not live|does not have any live streams/i.test(error.message)) return null;
    throw new Error("Could not check this creator's live stream. ClipFlow will retry automatically.");
  }
}

function captureStream({ inputUrl, audioUrl, outputPath, durationSec, isCancelled = () => false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(getFfmpegPath(), ["-hide_banner", "-loglevel", "error", "-y",
      "-rw_timeout", "20000000", "-i", inputUrl,
      ...(audioUrl ? ["-rw_timeout", "20000000", "-i", audioUrl] : []),
      "-t", String(durationSec), "-map", "0:v:0", "-map", audioUrl ? "1:a:0" : "0:a:0?", "-vf", "scale=-2:720",
      "-c:v", "libx264", "-preset", "veryfast", "-threads", "1", "-crf", "26",
      "-c:a", "aac", "-movflags", "+faststart", outputPath,
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let settled = false, checking = false;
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
    child.stderr.on("data", () => {});
    child.on("error", () => finish(captureError("The live recording tool could not start.")));
    child.on("close", code => finish(code === 0 ? null : captureError("The live stream could not be recorded. It may have ended or YouTube blocked access.")));
  });
}

async function prepareLiveCapture({ payload, sourceDir, isCancelled, onProgress }) {
  if (await isCancelled()) throw new Error("Job cancelled by user");
  const videoId = payload.metadata?.liveVideoId;
  if (!/^[\w-]{11}$/.test(videoId || "")) throw new Error("Invalid live video ID.");
  const durationSec = Math.max(30, Math.min(300, Number(process.env.LIVE_CAPTURE_SECONDS) || 120));
  await onProgress(5, "Connecting to the creator's live stream...");
  const info = await liveInfo(`https://www.youtube.com/watch?v=${videoId}`).catch(() => { throw captureError("YouTube could not open this live stream. ClipFlow will try the next section."); });
  if (!info.is_live || info.channel_id !== payload.metadata.liveChannelId) throw captureError("This creator is no longer live. Waiting for the next broadcast.");
  // YouTube live HLS may expose video and audio separately. Both inputs are bounded.
  const formats = (info.formats || []).filter(f => f.url && !f.has_drm && f.vcodec !== "none" && f.vcodec && Number(f.height) <= 720);
  const selected = formats.sort((a, b) => Number(b.height) - Number(a.height))[0];
  if (!selected) throw captureError("YouTube did not provide a recordable live stream.");
  const audio = selected.acodec === "none" ? (info.formats || []).filter(f => f.url && !f.has_drm && f.vcodec === "none" && f.acodec !== "none").at(-1) : null;
  if (selected.acodec === "none" && !audio) throw captureError("YouTube did not provide live audio.");
  const mediaUrl = value => {
    const url = new URL(value);
    if (url.protocol !== "https:" || !(url.hostname.endsWith(".googlevideo.com") || url.hostname.endsWith(".youtube.com"))) throw new Error("YouTube returned an unsupported live media address.");
    return url.href;
  };
  const inputUrl = mediaUrl(selected.url), audioUrl = audio ? mediaUrl(audio.url) : null;
  const inputPath = path.join(sourceDir, "live-capture.mp4");
  fs.mkdirSync(sourceDir, { recursive: true });
  await onProgress(8, `Recording a ${durationSec}-second live section...`);
  try {
    await captureStream({ inputUrl, audioUrl, outputPath: inputPath, durationSec, isCancelled });
    return { ...payload, sourceType: "upload", inputPath, sourceUrl: null, videoDurationSec: durationSec,
      metadata: { ...payload.metadata, duration: durationSec } };
  } catch (error) {
    fs.rmSync(inputPath, { force: true });
    throw error;
  }
}

module.exports = { findChannelLive, prepareLiveCapture, captureStream };
