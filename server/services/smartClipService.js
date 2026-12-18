const path = require("path");
const fs = require("fs");
const axios = require("axios");
const { execFile, execSync, spawn } = require("child_process");
const { exportsDir, uploadsDir, rootDir } = require("../utils/paths");
const { getPrimaryPythonPath } = require("../utils/pythonRuntime");

function getFFmpegPath() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  const localBin = path.resolve(__dirname, "../../bin/ffmpeg.exe");
  if (fs.existsSync(localBin)) return localBin;
  try {
    const cmd = process.platform === "win32" ? "where ffmpeg" : "which ffmpeg";
    const p = execSync(cmd).toString().trim().split("\r\n")[0].split("\n")[0];
    if (p && fs.existsSync(p)) return p;
  } catch {}
  return "ffmpeg";
}

function getPythonPath() {
  return getPrimaryPythonPath();
}

function toSeconds(t) {
  if (typeof t === "number" && Number.isFinite(t)) return t;
  const parts = String(t || "0")
    .split(":")
    .map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(parts[0]) || 0;
}

function secondsToTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = Math.floor(s % 60);
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function extractYouTubeId(url) {
  if (!url || typeof url !== "string") return "";
  const clean = url.trim();
  const regex = /(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=|shorts\/|live\/))([a-zA-Z0-9_-]{11})/;
  const match = clean.match(regex);
  if (match && match[1]) return match[1];
  if (/^[a-zA-Z0-9_-]{11}$/.test(clean)) return clean;
  try {
    const parsed = new URL(clean);
    const v = parsed.searchParams.get("v");
    if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
  } catch {}
  return "";
}

function isYouTubeUrl(url) {
  if (!url || typeof url !== "string") return false;
  return Boolean(extractYouTubeId(url));
}

// Map of active child processes per GenerationJob: jobId -> childProcess
const activeJobProcesses = new Map();

function registerJobProcess(jobId, proc) {
  if (!jobId || !proc) return;
  activeJobProcesses.set(String(jobId), proc);
}

function unregisterJobProcess(jobId, proc) {
  if (!jobId) return;
  const current = activeJobProcesses.get(String(jobId));
  if (current === proc || !proc) {
    activeJobProcesses.delete(String(jobId));
  }
}

function terminateJobProcess(jobId) {
  if (!jobId) return false;
  const proc = activeJobProcesses.get(String(jobId));
  if (!proc) return false;

  console.log(`[smartClipService] Terminating active child process for job ${jobId}`);
  activeJobProcesses.delete(String(jobId));

  try {
    proc.kill("SIGTERM");
    const timer = setTimeout(() => {
      try {
        if (proc && !proc.killed) {
          proc.kill("SIGKILL");
        }
      } catch {}
    }, 1500);
    if (timer.unref) timer.unref();
  } catch (err) {
    console.warn(`[smartClipService] Error terminating process for job ${jobId}:`, err.message);
  }
  return true;
}

// Rate-limit tracking to ensure at least 4-second cool-down between RapidAPI calls
let lastRapidApiCallTimestamp = 0;

async function enforceRapidApiCooldown() {
  const now = Date.now();
  const elapsed = now - lastRapidApiCallTimestamp;
  if (lastRapidApiCallTimestamp > 0 && elapsed < 4000) {
    const delay = 4000 - elapsed;
    console.log(`[smartClipService] Cool-down: waiting ${delay}ms before next RapidAPI trim request...`);
    await new Promise((res) => setTimeout(res, delay));
  }
  lastRapidApiCallTimestamp = Date.now();
}

/**
 * Downloads an individual clip snippet using RapidAPI's trim parameters.
 * Enables long-form podcast clipping (1-2+ hours) without downloading the full video.
 */
async function downloadTrimmedClipViaRapidApi({
  sourceUrl,
  clip,
  startTime,
  endTime,
  destinationDir = uploadsDir,
  jobId,
}) {
  const cleanId = extractYouTubeId(sourceUrl);
  if (!cleanId) {
    throw new Error(`Invalid YouTube source URL or ID: ${sourceUrl}`);
  }

  // Calculate trim parameters
  const rawStart = clip?.startTime != null ? clip.startTime : startTime;
  const rawEnd = clip?.endTime != null ? clip.endTime : endTime;
  const startSec = toSeconds(rawStart != null ? rawStart : 0);
  const endSec = toSeconds(rawEnd != null ? rawEnd : startSec + 60);

  const trimStart = Math.floor(startSec);
  const trimDuration = Math.max(1, Math.ceil(endSec - startSec));

  const targetDir = destinationDir || uploadsDir;
  fs.mkdirSync(targetDir, { recursive: true });
  const prefix = jobId ? `snippet_${String(jobId).replace(/[^\w-]/g, "_")}` : "snippet";
  const snippetPath = path.join(
    targetDir,
    `${prefix}_${cleanId}_${trimStart}_${Date.now()}.mp4`
  );

  const rapidApiKey = (process.env.RAPIDAPI_KEY || "").trim();
  const host = "youtube-video-fast-downloader-24-7.p.rapidapi.com";

  if (!rapidApiKey) {
    throw new Error("RAPIDAPI_KEY is not configured on the server. Please add your key in environment settings.");
  }

  const maxRapidApiAttempts = 2; // Initial attempt + 1 retry on network hiccup

  for (let attempt = 1; attempt <= maxRapidApiAttempts; attempt++) {
    try {
      await enforceRapidApiCooldown();

      const apiUrl = `https://${host}/download_video/${cleanId}?quality=18&trim_start_time=${trimStart}&trim_duration=${trimDuration}`;
      console.log(`[smartClipService] RapidAPI trim request (attempt ${attempt}/${maxRapidApiAttempts}): ${apiUrl}`);

      const response = await axios.get(apiUrl, {
        headers: {
          "x-rapidapi-host": host,
          "x-rapidapi-key": rapidApiKey,
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        timeout: 120000, // 120s timeout (2 minutes)
      });

      const data = response.data;
      const cdnUrl =
        data?.file ||
        data?.link ||
        data?.download_url ||
        data?.downloadUrl ||
        data?.url ||
        data?.video?.file ||
        data?.video?.url;

      if (!cdnUrl) {
        throw new Error(
          `RapidAPI returned no streamable file URL for trimmed clip: ${JSON.stringify(data || {})}`
        );
      }

      console.log(`[smartClipService] RapidAPI returned CDN URL: ${cdnUrl.slice(0, 80)}...`);

      // Poll CDN URL until status 200 (allow up to 120 seconds)
      const maxAttempts = 40;
      const pollIntervalMs = 3000;
      let fileReady = false;

      for (let poll = 1; poll <= maxAttempts; poll++) {
        try {
          const probe = await axios({
            method: "GET",
            url: cdnUrl,
            responseType: "stream",
            timeout: 15000,
            maxRedirects: 5,
            validateStatus: (status) => status === 200 || status === 404,
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            },
          });

          if (probe.status === 200) {
            try { probe.data.destroy(); } catch {}
            fileReady = true;
            break;
          }
          try { probe.data.destroy(); } catch {}
        } catch (probeErr) {}

        if (poll < maxAttempts) {
          await new Promise((r) => setTimeout(r, pollIntervalMs));
        }
      }

      // Stream the 60-second snippet (10-15MB) directly to disk
      console.log(`[smartClipService] Streaming trimmed snippet to disk: ${snippetPath}`);
      const downloadStream = await axios({
        method: "GET",
        url: cdnUrl,
        responseType: "stream",
        timeout: 120000, // 120s timeout
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
      });

      await new Promise((resolve, reject) => {
        const writer = fs.createWriteStream(snippetPath);
        downloadStream.data.pipe(writer);
        writer.on("finish", resolve);
        writer.on("error", (err) => {
          try { if (fs.existsSync(snippetPath)) fs.unlinkSync(snippetPath); } catch {}
          reject(err);
        });
        downloadStream.data.on("error", (err) => {
          try { if (fs.existsSync(snippetPath)) fs.unlinkSync(snippetPath); } catch {}
          reject(err);
        });
      });

      if (fs.existsSync(snippetPath) && fs.statSync(snippetPath).size > 5000) {
        console.log(`[smartClipService] ✅ Successfully downloaded trimmed snippet (${(fs.statSync(snippetPath).size / 1024 / 1024).toFixed(2)} MB): ${snippetPath}`);
        return snippetPath;
      }

      throw new Error("Downloaded snippet file is missing or empty");
    } catch (rapidErr) {
      console.warn(`[smartClipService] RapidAPI trim download attempt ${attempt}/${maxRapidApiAttempts} failed (${rapidErr.message})`);
      try { if (fs.existsSync(snippetPath)) fs.unlinkSync(snippetPath); } catch {}

      // A provider limit is not a network hiccup. Let the job switch providers
      // instead of spending two requests on every selected moment.
      if (rapidErr.response?.status === 429) {
        const limitError = new Error("FAST downloader request allowance or rate limit reached (HTTP 429).");
        limitError.code = "FAST_DOWNLOAD_LIMIT";
        throw limitError;
      }

      if (attempt < maxRapidApiAttempts) {
        console.log("[smartClipService] Network hiccup detected. Retrying RapidAPI trim download in 4 seconds...");
        await new Promise((res) => setTimeout(res, 4000));
      } else {
        throw new Error(`RapidAPI trimmed download failed after ${maxRapidApiAttempts} attempts: ${rapidErr.message}`);
      }
    }
  }

  throw new Error(`Failed to download trimmed video segment (${trimStart}s - ${trimStart + trimDuration}s)`);
}

function runFaceTrackingReframe({ inputPath, startTime, endTime, aspectRatio, outputDir, jobId }) {
  return new Promise((resolve, reject) => {
    // Cloud / Render guard: skip OpenCV frame-by-frame on cloud container to run ultrafast FFmpeg center-crop
    if (process.env.RENDER || process.env.IS_RENDER || process.env.DISABLE_OPENCV_REFRAME === "true") {
      return reject(new Error("Cloud environment detected: using high-speed FFmpeg smart crop"));
    }

    const pythonBin = getPythonPath();
    const scriptPath = path.resolve(rootDir, "python", "smart_reframe.py");

    const isCmd = pythonBin === "python" || pythonBin === "python3";
    if ((!isCmd && !fs.existsSync(pythonBin)) || !fs.existsSync(scriptPath)) {
      return reject(new Error(`Python (${pythonBin}) or smart_reframe.py not found`));
    }

    const safeStart = typeof startTime === "number" ? secondsToTime(startTime) : (startTime || "00:00:00");
    const safeEnd = typeof endTime === "number" ? secondsToTime(endTime) : (endTime || "00:00:30");
    const ratio = aspectRatio || "9:16";
    const targetOutDir = outputDir || exportsDir;
    fs.mkdirSync(targetOutDir, { recursive: true });

    const proc = spawn(pythonBin, [
      scriptPath,
      inputPath,
      targetOutDir,
      safeStart,
      safeEnd,
      ratio,
    ], { windowsHide: true });

    if (jobId) registerJobProcess(jobId, proc);

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timeoutMs = Number(process.env.SMART_REFRAME_TIMEOUT_MS) || 25000;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill("SIGKILL"); } catch {}
        reject(new Error(`Face tracking reframe timed out (${Math.round(timeoutMs / 1000)}s limit)`));
      }
    }, timeoutMs);

    proc.stdout.on("data", (d) => { stdout += d.toString(); });
    proc.stderr.on("data", (d) => { stderr += d.toString(); });

    proc.on("close", (code) => {
      if (jobId) unregisterJobProcess(jobId, proc);
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code === 0) {
        try {
          const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
          const lastLine = lines[lines.length - 1];
          const parsed = JSON.parse(lastLine || "{}");
          if (parsed.success && parsed.outputPath && fs.existsSync(parsed.outputPath)) {
            return resolve({
              fileName: parsed.fileName || path.basename(parsed.outputPath),
              outputPath: parsed.outputPath,
            });
          }
        } catch (e) {
          return reject(new Error(`Failed to parse smart_reframe output: ${stdout}`));
        }
      }
      reject(new Error(`smart_reframe exited with code ${code}: ${stderr || stdout}`));
    });

    proc.on("error", (err) => {
      if (jobId) unregisterJobProcess(jobId, proc);
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(err);
    });
  });
}

/**
 * Main smart clip generator.
 * Downloads trimmed snippet (if YouTube) and processes it with FFmpeg / face tracking reframe.
 */
function detectCreatorFacecam(inputPath, startTime, endTime, jobId) {
  return new Promise(resolve => {
    const script = path.resolve(rootDir, "python", "creator_facecam.py");
    const child = execFile(getPythonPath(), [script, inputPath, String(toSeconds(startTime)), String(toSeconds(endTime))],
      { timeout: 15000, maxBuffer: 32768, windowsHide: true }, (error, stdout) => {
        if (jobId) unregisterJobProcess(jobId, child);
        if (error) {
          if (!error.killed) console.warn("[Creator Monitor] Facecam detection unavailable for this clip.");
          return resolve(null);
        }
        try { return resolve(JSON.parse(stdout)); }
        catch { return resolve(null); }
      });
    if (jobId) registerJobProcess(jobId, child);
  });
}

async function smartGenerateClip({
  inputPath,
  sourceUrl,
  clip,
  startTime,
  endTime,
  aspectRatio,
  dualView,
  autoFacecam = false,
  outputDir,
  jobId,
}) {
  const targetDir = outputDir || exportsDir;
  fs.mkdirSync(targetDir, { recursive: true });

  const rawSource = sourceUrl || inputPath;
  const isYouTube = Boolean(
    rawSource &&
      isYouTubeUrl(rawSource) &&
      (!inputPath || !fs.existsSync(inputPath) || isYouTubeUrl(inputPath))
  );

  let effectiveInputPath = inputPath;
  let isTempSnippet = false;
  let reframeStartTime = startTime;
  let reframeEndTime = endTime;

  // If source is a YouTube video, download ONLY the trimmed snippet via RapidAPI trim parameters
  if (isYouTube) {
    console.log(`[smartClipService] Downloading trimmed segment for YouTube source: ${rawSource}`);
    let downloadedSnippet;
    try {
      downloadedSnippet = await downloadTrimmedClipViaRapidApi({
        sourceUrl: rawSource,
        clip,
        startTime,
        endTime,
        destinationDir: targetDir,
        jobId,
      });
    } catch (error) {
      if (error.code !== "FAST_DOWNLOAD_LIMIT" && error.message !== "Job cancelled by user") {
        error.code = "YOUTUBE_SOURCE_UNAVAILABLE";
      }
      throw error;
    }

    effectiveInputPath = downloadedSnippet;
    isTempSnippet = true;

    // The downloaded snippet is ALREADY cut to the exact clip window.
    // Therefore, within the snippet, the video starts at 0!
    const startSec = clip?.startTime != null ? Number(clip.startTime) : toSeconds(startTime);
    const endSec = clip?.endTime != null ? Number(clip.endTime) : toSeconds(endTime);
    const clipDuration = Math.max(1, Math.ceil(endSec - startSec));

    reframeStartTime = "00:00:00";
    reframeEndTime = secondsToTime(clipDuration);
  }

  if (!effectiveInputPath || !fs.existsSync(effectiveInputPath)) {
    throw new Error(`Video source file not found for smart clipping: ${effectiveInputPath}`);
  }

  try {
    if (autoFacecam && !dualView) {
      const inset = await detectCreatorFacecam(effectiveInputPath, reframeStartTime, reframeEndTime, jobId);
      if (inset) dualView = { main: { x: 0, y: 0, width: 1, height: 1 }, inset };
    }
    // Dual view uses the user's two selected source regions, so skip auto face tracking.
    if (!dualView) try {
      const faceTracked = await runFaceTrackingReframe({
        inputPath: effectiveInputPath,
        startTime: reframeStartTime,
        endTime: reframeEndTime,
        aspectRatio,
        outputDir: targetDir,
        jobId,
      });
      return faceTracked;
    } catch (err) {
      console.warn("Face tracking reframe failed, using fallback center crop:", err.message);
    }

    // 2. Fallback: Fast FFmpeg center crop
    return await new Promise((resolve, reject) => {
      const ratio = aspectRatio || "9:16";
      const [rW, rH] = ratio.split(":").map(Number);
      const targetW = 720;
      const targetH = Math.round((targetW * (rH || 16)) / (rW || 9));
      const duration = Math.max(1, toSeconds(reframeEndTime) - toSeconds(reframeStartTime));

      const prefix = jobId ? `smart_clip_${String(jobId).replace(/[^\w-]/g, "_")}` : "smart_clip";
      const fileName = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`;
      const outputPath = path.join(targetDir, fileName);

      const ffmpegPath = getFFmpegPath();

      // The Render worker shares its memory with the web process.
      const renderThreadLimit = process.env.RENDER || process.env.IS_RENDER;
      const args = [
        "-y",
        ...(renderThreadLimit ? ["-filter_threads", "1", "-filter_complex_threads", "1", "-threads", "1"] : []),
        "-ss",
        String(toSeconds(reframeStartTime)),
        "-i",
        effectiveInputPath,
        "-t",
        String(duration),
      ];
      if (dualView) {
        const cropExpr = (crop) => {
          const values = [crop?.x, crop?.y, crop?.width, crop?.height].map(Number);
          if (values.some((value) => !Number.isFinite(value)) || values[0] < 0 || values[1] < 0 || values[2] < 0.04 || values[3] < 0.04 || values[0] + values[2] > 1 || values[1] + values[3] > 1) {
            throw new Error("Invalid dual view crop region.");
          }
          const [x, y, width, height] = values.map((value) => value.toFixed(5));
          return `crop=trunc(iw*${width}/2)*2:trunc(ih*${height}/2)*2:trunc(iw*${x}/2)*2:trunc(ih*${y}/2)*2`;
        };
        const insetWidth = Math.round(targetW * 0.32);
        const insetHeight = Math.round(targetH * 0.28);
        const mainW = cropExpr(dualView.main);
        const baseFilter = `${mainW},scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH}`;
        const facecams = [dualView.inset,dualView.inset2].map((crop,index)=>({crop,index})).filter(item=>item.crop);
        if (facecams.length) {
          const outputs = ['[mainIn]',...facecams.map((_,index)=>`[faceIn${index}]`)];
          const filters = [`[0:v]split=${outputs.length}${outputs.join('')}`,`[mainIn]${baseFilter}[base]`];
          let base = 'base';
          facecams.forEach(({crop,index},layer) => {
            filters.push(`[faceIn${layer}]${cropExpr(crop)},scale=${insetWidth}:${insetHeight}:force_original_aspect_ratio=decrease:force_divisible_by=2[face${layer}]`);
            const position = crop.position;
            if (position && (![position.x,position.y].every(Number.isFinite) || position.x < 0 || position.y < 0 || position.x > 1 || position.y > 1)) throw new Error('Invalid facecam position');
            const x = position ? `min(max(W*${position.x},0),W-w)` : index === 0 ? 'W-w-W*0.05' : 'W*0.05';
            const y = position ? `min(max(H*${position.y},0),H-h)` : 'H*0.028125';
            const output = layer === facecams.length-1 ? 'v' : `composed${layer}`;
            filters.push(`[${base}][face${layer}]overlay=x='${x}':y='${y}'[${output}]`);
            base = output;
          });
          args.push('-filter_complex',filters.join(';'),'-map','[v]','-map','0:a?');
        } else {
          args.push('-vf',baseFilter);
        }
      } else {
        args.push("-vf", `scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH}`);
      }
      args.push(
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "26",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        "-threads",
        renderThreadLimit ? "1" : "0",
        outputPath,
      );

      const child = spawn(ffmpegPath, args, { windowsHide: true });
      if (jobId) registerJobProcess(jobId, child);

      let stderr = "";
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });

      child.on("close", (code) => {
        if (jobId) unregisterJobProcess(jobId, child);
        if (code === 0 && fs.existsSync(outputPath)) {
          resolve({ fileName, outputPath });
        } else {
          reject(
            new Error(`FFmpeg failed (code ${code}): ${stderr.slice(-300)}`)
          );
        }
      });

      child.on("error", (err) => {
        if (jobId) unregisterJobProcess(jobId, child);
        reject(new Error(`FFmpeg not found: ${err.message}`));
      });
    });
  } finally {
    // Clean up temporary snippet file
    if (isTempSnippet && effectiveInputPath && fs.existsSync(effectiveInputPath)) {
      try {
        fs.unlinkSync(effectiveInputPath);
      } catch (cleanupErr) {
        console.warn(`[smartClipService] Failed to clean up temp snippet ${effectiveInputPath}:`, cleanupErr.message);
      }
    }
  }
}

const { getDynamicClipQuota } = require("./smartClipRanker");

module.exports = {
  smartGenerateClip,
  downloadTrimmedClipViaRapidApi,
  runFaceTrackingReframe,
  registerJobProcess,
  unregisterJobProcess,
  terminateJobProcess,
  extractYouTubeId,
  isYouTubeUrl,
  getDynamicClipQuota,
};
