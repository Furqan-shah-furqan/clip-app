const fs = require("fs");
const supabaseClipStorage = require("./storage/supabaseClipStorage");
const getClipTitleFromText = require("../../public/clip-title");
const path = require("path");
const axios = require("axios");
const { spawn } = require("child_process");
const ffmpeg = require("fluent-ffmpeg");
const {
  rootDir,
  uploadsDir,
  exportsDir,
  getJobWorkspace,
} = require("../utils/paths");
const { smartGenerateClip } = require("./smartClipService");
const { createYouTubeClipSession } = require("./youtubeClipSession");
const { getPythonCandidates } = require("../utils/pythonRuntime");
const { findSmartClipMoments, getDynamicClipQuota } = require("./smartClipRanker");
const {
  isValidYouTubeUrl,
  extractYouTubeId,
  cleanupFile,
} = require("./youtubeDownloader");

// Configure ffprobe binary path for local Windows or Linux container
if (process.platform === "win32") {
  const localWinFfprobe = path.resolve(rootDir, "bin", "ffprobe.exe");
  if (fs.existsSync(localWinFfprobe)) {
    ffmpeg.setFfprobePath(localWinFfprobe);
  }
} else if (fs.existsSync("/usr/bin/ffprobe")) {
  ffmpeg.setFfprobePath("/usr/bin/ffprobe");
}

function probeVideoDuration(filePath) {
  return new Promise((resolve, reject) => {
    if (!filePath || !fs.existsSync(filePath)) {
      return resolve(0);
    }
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) return reject(err);
      const duration = Number(metadata?.format?.duration) || 0;
      resolve(duration);
    });
  });
}

function timeToSeconds(timeStr) {
  if (!timeStr) return 0;
  const parts = String(timeStr).split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return NaN;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return NaN;
}

function secondsToTime(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds || 0));
  const hrs = String(Math.floor(s / 3600)).padStart(2, "0");
  const mins = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const secs = String(s % 60).padStart(2, "0");
  return `${hrs}:${mins}:${secs}`;
}

function ensureValidClipWindow(startTime, endTime) {
  const startSec = timeToSeconds(startTime);
  const endSec = timeToSeconds(endTime);
  if (Number.isNaN(startSec) || Number.isNaN(endSec)) throw new Error("Invalid start or end time format");
  if (endSec <= startSec) throw new Error("End time must be greater than start time");
  return { startSec, endSec, durationSec: endSec - startSec };
}

function cleanSmartClipError(error) {
  const raw = String(error?.message || error || "");

  // Detect YouTube authentication / bot / download blocks
  if (
    raw.includes("Sign in to confirm you're not a bot") ||
    raw.includes("confirm you're not a bot") ||
    raw.includes("Please sign in") ||
    raw.includes("LOGIN_REQUIRED") ||
    raw.includes("PO Token") ||
    raw.includes("Proof of Origin") ||
    raw.includes("All download strategies exhausted") ||
    raw.includes("YOUTUBE_AUTH_REQUIRED") ||
    raw.includes("BOT_CHECK") ||
    raw.includes("PO_TOKEN_REQUIRED") ||
    raw.includes("yt-dlp") ||
    raw.includes("github.com/yt-dlp") ||
    error?.code === "BOT_CHECK" ||
    error?.code === "PO_TOKEN_REQUIRED" ||
    error?.code === "YOUTUBE_AUTH_REQUIRED" ||
    error?.authRequired
  ) {
    return "ClipFlow found the viral moments, but YouTube blocked automatic video download. Upload the source video to continue.";
  }

  if (raw.includes("The uploaded video does not match the selected clip timestamps")) {
    return raw;
  }

  if (raw.includes("Video unavailable") || raw.includes("Private video") || raw.includes("removed on YouTube")) {
    return "This video is unavailable, private, or has been removed on YouTube. Please check the URL.";
  }

  if (raw.includes("RAPIDAPI_KEY is not configured")) {
    return "RAPIDAPI_KEY is not configured on the server. Please add your key in Render environment settings.";
  }
  if (raw.includes("RapidAPI file preparation timed out") || raw.includes("Timed out waiting for RapidAPI")) {
    return "RapidAPI CDN video preparation timed out. Try another video or upload directly.";
  }
  if (raw.includes("HTTP 403") || raw.includes("Forbidden")) {
    return "ClipFlow found the viral moments, but YouTube blocked automatic video download. Upload the source video to continue.";
  }
  if (raw.includes("transcript")) return raw;

  return "ClipFlow found the viral moments, but YouTube blocked automatic video download. Upload the source video to continue.";
}

function vttTimeToSeconds(value = "") {
  const clean = String(value || "").replace(",", ".").trim();
  const parts = clean.split(":").map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(clean) || 0;
}

function parseTranscriptVtt(vttText = "") {
  const segments = [];
  const lines = String(vttText || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes("-->")) continue;
    const [startRaw, endRawFull] = line.split("-->");
    const endRaw = String(endRawFull || "").trim().split(/\s+/)[0];
    const start = vttTimeToSeconds(startRaw);
    const end = vttTimeToSeconds(endRaw);
    const textLines = [];
    i++;
    while (i < lines.length && lines[i].trim()) {
      textLines.push(lines[i].replace(/<[^>]+>/g, " ").trim());
      i++;
    }
    const text = textLines.join(" ").replace(/\s+/g, " ").trim();
    if (text && end > start) segments.push({ start, end, text });
  }
  return segments;
}

async function getFallbackSegmentsFromVideoMeta(videoId, apiKey) {
  // Do NOT fabricate timed captions from video metadata.
  // Return empty array so real audio transcription pipeline is used.
  return [];
}

async function getYouTubeSmartTranscript(sourceUrl) {
  if (!sourceUrl || !isValidYouTubeUrl(sourceUrl)) throw new Error("Valid YouTube source URL is required");
  const videoId = extractYouTubeId(sourceUrl);
  if (!videoId) throw new Error("Could not extract YouTube video ID");

  // 1. Try real YouTube transcript via youtubeTranscriptService first
  try {
    const { fetchYouTubeTranscript } = require("./youtubeTranscriptService");
    const transcript = await fetchYouTubeTranscript(videoId);
    if (Array.isArray(transcript) && transcript.length) {
      console.log(`[SmartGenerationService] Retrieved ${transcript.length} transcript segments via youtubeTranscriptService for ${videoId}`);
      return transcript;
    }
  } catch (ytErr) {
    console.warn(`[SmartGenerationService] youtubeTranscriptService fetch notice for ${videoId}:`, ytErr.message);
  }

  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) return generateFallbackSegments();

  try {
    const captionsRes = await axios.get(
      `https://www.googleapis.com/youtube/v3/captions?part=snippet&videoId=${videoId}&key=${apiKey}`
    );
    const tracks = captionsRes.data.items || [];
    const enTrack = tracks.find((t) => t.snippet.language === "en" || t.snippet.trackKind === "asr");
    if (!enTrack) return await getFallbackSegmentsFromVideoMeta(videoId, apiKey);
    const captionRes = await axios.get(
      `https://www.googleapis.com/youtube/v3/captions/${enTrack.id}?tfmt=vtt&key=${apiKey}`,
      { responseType: "text" }
    );
    const segments = parseTranscriptVtt(captionRes.data);
    if (segments.length) return segments;
    return await getFallbackSegmentsFromVideoMeta(videoId, apiKey);
  } catch (err) {
    return await getFallbackSegmentsFromVideoMeta(videoId, apiKey);
  }
}

function resolveSmartInputVideo(inputPath = "") {
  if (!inputPath) return null;
  const raw = String(inputPath).trim();
  const base = path.basename(raw);
  const candidates = [raw, path.join(uploadsDir, base)];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function generateFallbackSegments() {
  // Do NOT return mock phrases ("This is a powerful moment...", etc.).
  // Only real audio transcription is allowed.
  return [];
}

async function getLocalSmartTranscript(inputPath, deadline = Infinity) {
  const videoPath = resolveSmartInputVideo(inputPath);
  if (!videoPath) throw new Error("Input video file not found for smart clipping");

  const pythonCandidates = getPythonCandidates();
  const TRANSCRIBE_SCRIPT = path.join(rootDir, "python", "transcribe_whisper.py");

  if (fs.existsSync(TRANSCRIBE_SCRIPT)) {
    for (const pythonBin of pythonCandidates) {
      if (Date.now() >= deadline) break;
      try {
        const result = await new Promise((resolve, reject) => {
          const options = { windowsHide: true };
          if (Number.isFinite(deadline) && (process.env.RENDER || process.env.IS_RENDER)) {
            // Clip titles are best-effort and share memory with the web process.
            options.env = { ...process.env, WHISPER_MODEL: "tiny", WHISPER_CPU_THREADS: "1", WHISPER_BEAM_SIZE: "1" };
          }
          const child = spawn(pythonBin, [TRANSCRIBE_SCRIPT, videoPath], options);
          const timeout = Number.isFinite(deadline)
            ? setTimeout(() => child.kill(), Math.max(0, deadline - Date.now()))
            : null;
          let stdout = "", stderr = "";
          child.stdout.on("data", (d) => { stdout += d.toString(); });
          child.stderr.on("data", (d) => { stderr += d.toString(); });
          child.on("close", (code) => {
            clearTimeout(timeout);
            if (code !== 0) return reject(new Error(stderr || "Transcription failed"));
            try {
              const parsed = JSON.parse(stdout || "{}");
              resolve(Array.isArray(parsed.segments) ? parsed.segments : []);
            } catch { reject(new Error("Invalid transcription output")); }
          });
          child.on("error", (error) => { clearTimeout(timeout); reject(error); });
        });
        if (result.length) return result;
      } catch { continue; }
    }
  }

  return generateFallbackSegments();
}

const RAPIDAPI_FAST_HOST = "youtube-video-fast-downloader-24-7.p.rapidapi.com";

const YOUTUBE_SOURCE_DOWNLOAD_TIMEOUT_MS = Number(
  process.env.YOUTUBE_SOURCE_DOWNLOAD_TIMEOUT_MS || 600000
);

async function downloadVideoViaRapidApi(
  sourceUrl,
  destinationDir = uploadsDir,
  onProgress = () => {}
) {
  const videoId = extractYouTubeId(sourceUrl);
  if (!videoId) throw new Error("Invalid YouTube URL: unable to extract Video ID");

  const rapidApiKey = (process.env.RAPIDAPI_KEY || "").trim();
  const targetPath = path.join(destinationDir, `yt_rapidapi_${videoId}_${Date.now()}.mp4`);

  // If RapidAPI key is not configured, seamlessly hand off to youtubeDownloader's multi-tier engine
  if (!rapidApiKey) {
    console.log("[SmartGenerationService] RAPIDAPI_KEY not configured. Handing off to local downloader engine...");
    onProgress(48, "Using direct video downloader...");
    const { downloadYouTubeSource } = require("./youtubeDownloader");
    return await downloadYouTubeSource({ sourceUrl, targetPath });
  }

  const host = RAPIDAPI_FAST_HOST;
  const cleanId = videoId.trim();
  const apiUrl = `https://youtube-video-fast-downloader-24-7.p.rapidapi.com/download_video/${cleanId}?quality=720`;

  console.log(`[RapidAPI][FAST] Requesting download payload from verified contract: ${apiUrl}`);
  onProgress(46, "Resolving video download stream from RapidAPI...");

  let response;
  try {
    response = await axios.get(apiUrl, {
      headers: {
        "x-rapidapi-host": host,
        "x-rapidapi-key": rapidApiKey,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
      timeout: 35000,
    });
  } catch (err) {
    const status = err.response?.status;
    const msg = err.response?.data?.message || err.response?.data?.error || err.message;
    console.warn(`[RapidAPI][FAST] Request failed (HTTP ${status || "ERR"}): ${msg}. Trying fallback downloader...`);
    const { downloadYouTubeSource } = require("./youtubeDownloader");
    return await downloadYouTubeSource({ sourceUrl, targetPath });
  }

  const data = response.data;
  const cdnUrl = data.file || data.link || data.download_url || data.downloadUrl || data.url || data.video?.file || data.video?.url;
  if (!cdnUrl) {
    console.warn("[RapidAPI][FAST] No CDN URL in payload. Falling back to alternative downloader...");
    const { downloadYouTubeSource } = require("./youtubeDownloader");
    return await downloadYouTubeSource({ sourceUrl, targetPath });
  }

  const cdnFileUrl = cdnUrl;
  console.log(`[RapidAPI][FAST] Extracted direct CDN file URL: ${cdnFileUrl.slice(0, 80)}...`);

  const maxAttempts = 30;
  const pollIntervalMs = 6000;
  let fileReady = false;
  fs.mkdirSync(destinationDir, { recursive: true });

  console.log(`[RapidAPI-Poll] Starting safe polling for CDN file: ${cdnFileUrl.slice(0, 80)}...`);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      onProgress(48, `Waiting for video CDN stream (attempt ${attempt}/${maxAttempts})...`);
      const probe = await axios({
        method: "GET",
        url: cdnFileUrl,
        responseType: "stream",
        timeout: 15000,
        maxRedirects: 5,
        validateStatus: (status) => status === 200 || status === 404,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
      });

      if (probe.status === 200) {
        console.log(`[RapidAPI-Poll] ✅ CDN file ready on attempt ${attempt} (HTTP 200)`);
        console.log(`[RapidAPI-Stream] Streaming completed CDN file to disk: ${targetPath}`);

        const totalBytes = Number(probe.headers["content-length"]) || 0;
        let downloadedBytes = 0;
        let lastProgressUpdate = 0;

        const writer = fs.createWriteStream(targetPath);
        await new Promise((resolve, reject) => {
          probe.data.on("data", (chunk) => {
            downloadedBytes += chunk.length;
            const now = Date.now();
            if (now - lastProgressUpdate > 1800) {
              lastProgressUpdate = now;
              if (totalBytes > 0) {
                const ratio = Math.min(1, downloadedBytes / totalBytes);
                const mappedPercent = Math.min(64, Math.round(48 + ratio * 16));
                const dlMb = (downloadedBytes / 1048576).toFixed(1);
                const totMb = (totalBytes / 1048576).toFixed(1);
                onProgress(mappedPercent, `Downloading source video — ${dlMb} MB / ${totMb} MB (${Math.round(ratio * 100)}%)`);
              } else {
                const dlMb = (downloadedBytes / 1048576).toFixed(1);
                onProgress(54, `Downloading source video — ${dlMb} MB downloaded`);
              }
            }
          });

          probe.data.pipe(writer);
          writer.on("finish", () => {
            writer.close(() => {
              if (!fs.existsSync(targetPath)) return reject(new Error("File stream failed to write to disk."));
              const stat = fs.statSync(targetPath);
              if (stat.size < 5000) {
                cleanupFile(targetPath);
                return reject(new Error(`Downloaded file is too small or incomplete (${stat.size} bytes).`));
              }
              console.log(`[RapidAPI-Stream] ✅ Saved ${(stat.size / 1024 / 1024).toFixed(2)} MB to ${targetPath}`);
              onProgress(64, `Source video ready (${(stat.size / 1024 / 1024).toFixed(1)} MB)`);
              resolve();
            });
          });
          writer.on("error", (err) => {
            cleanupFile(targetPath);
            reject(err);
          });
          probe.data.on("error", (err) => {
            cleanupFile(targetPath);
            reject(err);
          });
        });

        fileReady = true;
        break;
      }

      if (probe.status === 404) {
        try { probe.data.destroy(); } catch {}
        console.log("File still preparing, retrying in 6s...");
      } else {
        try { probe.data.destroy(); } catch {}
        console.log(`[RapidAPI-Poll] Received HTTP ${probe.status}, retrying in 6s...`);
      }
    } catch (err) {
      console.log("File still preparing, retrying in 6s...");
    }

    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  if (!fileReady) {
    console.warn("[RapidAPI-Poll] RapidAPI file preparation timed out. Trying fallback downloader...");
    const { downloadYouTubeSource } = require("./youtubeDownloader");
    return await downloadYouTubeSource({ sourceUrl, targetPath });
  }

  return targetPath;
}

function buildSmartGeneratedClipPayload(result, suggestion, normalizedSourceType, options = {}) {
  const outputStat = fs.existsSync(result.outputPath) ? fs.statSync(result.outputPath) : null;
  const startTime = suggestion.start || secondsToTime(suggestion.startSec || 0);
  const endTime = suggestion.end || secondsToTime(suggestion.endSec || 0);
  const duration = Math.max(0, timeToSeconds(endTime) - timeToSeconds(startTime));

  const title = suggestion.title || `Moment at ${startTime}`;
  const persistentUrl = options.storageUrl || null;
  const localDownloadUrl = `/api/files/download/${result.fileName}`;
  const accessibleUrl = persistentUrl || localDownloadUrl;
  const captions = Array.isArray(options.captions)
    ? options.captions
    : Array.isArray(suggestion.captions)
    ? suggestion.captions
    : [];

  return {
    message: "Smart clip generated successfully",
    fileName: result.fileName,
    outputPath: result.outputPath,
    filePath: result.outputPath,
    storageUrl: persistentUrl,
    downloadUrl: accessibleUrl,
    previewUrl: accessibleUrl,
    startTime,
    endTime,
    startSec: suggestion.startSec,
    endSec: suggestion.endSec,
    duration,
    durationSec: duration,
    size: outputStat?.size || 0,
    sourceType: normalizedSourceType,
    hook: title,
    title,
    smartScore: suggestion.score || 0,
    score: suggestion.score || 0,
    smartReason: suggestion.reason || "Smart transcript moment",
    reason: suggestion.reason || "Smart transcript moment",
    signals: suggestion.signals || [],
    previewText: suggestion.previewText || suggestion.text || "",
    captions,
    captionSchemaVersion: captions.length > 0 ? 2 : undefined,
  };
}

/**
 * Main smart generation orchestrator.
 * Fully decoupled from Express request lifecycle.
 * Executes in isolated workspace and reports stage and progress updates.
 */
async function persistGeneratedClip(result, { userId, generationJobId, index, onSaving }) {
  if (userId && supabaseClipStorage.isConfigured()) {
    try {
      onSaving();
      await supabaseClipStorage.uploadClip(userId, result.outputPath);
      console.log(`[SmartGenerationService][Job ${generationJobId}] Stored clip ${index + 1} in Supabase.`);
    } catch (error) {
      console.warn(`[SmartGenerationService][Job ${generationJobId}] ${error.message}`);
    }
    return null;
  }

  if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) return null;
  try {
    onSaving();
    const { uploadVideoToCloudinary } = require("./storage/cloudinaryStorageService");
    const cloud = await uploadVideoToCloudinary(result.outputPath, {
      folder: `clipflow/jobs/${generationJobId}/clips`, publicId: `clip-${index}`, timeoutMs: 15000,
    });
    return cloud.secureUrl;
  } catch (error) {
    console.warn(`[SmartGenerationService][Job ${generationJobId}] Cloudinary clip upload warning:`, error.message);
    return null;
  }
}

async function runSmartGeneration({
  generationJobId,
  userId,
  payload,
  onProgress = () => {},
  onClipGenerated = async () => {},
  isCancelled = () => false,
}) {
  const workspace = getJobWorkspace(generationJobId);
  // Idempotent retry cleanup: clean job-scoped clips and temp directory
  try {
    if (fs.existsSync(workspace.clipsDir)) {
      fs.rmSync(workspace.clipsDir, { recursive: true, force: true });
    }
    fs.mkdirSync(workspace.clipsDir, { recursive: true });
    if (fs.existsSync(workspace.tempDir)) {
      fs.rmSync(workspace.tempDir, { recursive: true, force: true });
    }
    fs.mkdirSync(workspace.tempDir, { recursive: true });
  } catch {}

  const {
    sourceType,
    inputPath,
    sourceUrl,
    segments,
    maxClips,
    minScore,
    clipLengthSec,
    minDurationSec,
    maxDurationSec,
    aspectRatio,
    videoDurationSec,
    dualView,
  } = payload || {};

  const normalizedSourceType = sourceType === "youtube" ? "youtube" : "upload";
  const safeMaxClips = Math.max(1, Math.min(30, Number(maxClips) || 8));
  const safeMinScore = Math.max(1, Math.min(100, Number(minScore) || 50));

  if (normalizedSourceType === "youtube" && (!sourceUrl || !isValidYouTubeUrl(sourceUrl))) {
    throw new Error("Valid YouTube source URL is required.");
  }
  if (normalizedSourceType !== "youtube" && !inputPath) {
    throw new Error("Input video file is required.");
  }

  if (await isCancelled()) throw new Error("Job cancelled by user");

  // Step 1: Detect continuation mode (user uploading source video for pre-selected viral moments)
  const isContinuation =
    Boolean(payload.isContinuation) ||
    (Array.isArray(segments) &&
      segments.length > 0 &&
      (segments[0].startSec !== undefined ||
        segments[0].score !== undefined ||
        segments[0].hook !== undefined));

  let suggestions = [];
  let transcriptSegments = [];

  if (isContinuation) {
    console.log(
      `[SmartGenerationService][Job ${generationJobId}] Continuation job detected: Reusing ${segments.length} saved viral moments. Skipping transcript extraction & AI scoring.`
    );
    onProgress(35, `Reusing ${segments.length} saved viral moments from transcript...`);
    suggestions = segments.map((s, idx) => ({
      ...s,
      startSec: Number(s.startSec != null ? s.startSec : timeToSeconds(s.start || 0)),
      endSec: Number(s.endSec != null ? s.endSec : timeToSeconds(s.end || 30)),
      start: s.start || secondsToTime(s.startSec || 0),
      end: s.end || secondsToTime(s.endSec || 30),
      durationSec:
        Number(s.durationSec) ||
        Math.max(
          5,
          Number(s.endSec != null ? s.endSec : timeToSeconds(s.end || 30)) -
            Number(s.startSec != null ? s.startSec : timeToSeconds(s.start || 0))
        ),
      title: s.title || s.hook || `Smart Clip #${idx + 1}`,
      score: Number(s.score || 80),
      reason: s.reason || s.smartReason || "Pre-selected viral moment",
      signals: Array.isArray(s.signals) ? s.signals : ["saved moment"],
      previewText: s.previewText || s.text || "",
    }));
  } else {
    // Standard pipeline: Transcript extraction
    onProgress(10, "Extracting transcript...");
    if (Array.isArray(segments) && segments.length) {
      transcriptSegments = segments;
    } else if (normalizedSourceType === "youtube") {
      transcriptSegments = await getYouTubeSmartTranscript(sourceUrl);
    } else {
      transcriptSegments = await getLocalSmartTranscript(inputPath);
    }

    if (await isCancelled()) throw new Error("Job cancelled by user");

    // Viral moment selection & ranking
    onProgress(30, "Analyzing content & finding viral moments...");
    const maxTranscriptEnd = Array.isArray(transcriptSegments) && transcriptSegments.length
      ? Math.ceil(transcriptSegments[transcriptSegments.length - 1].end || transcriptSegments[transcriptSegments.length - 1].start || 0)
      : 0;
    const effectiveVideoDuration =
      Number(payload.metadata?.duration || videoDurationSec) || maxTranscriptEnd || 0;
    const dynamicQuota = getDynamicClipQuota(effectiveVideoDuration);
    const targetClipCount = (payload.metadata?.creatorVideoId || payload.metadata?.creatorLiveCaptureId)
      ? Math.min(dynamicQuota || safeMaxClips,safeMaxClips)
      : dynamicQuota || safeMaxClips;
    console.log(
      `[SmartGenerationService][Job ${generationJobId}] Video duration: ${Math.round(effectiveVideoDuration)}s (${Math.floor(effectiveVideoDuration / 60)} min) -> Dynamic Clip Quota: ${targetClipCount} clips`
    );

    const allSuggestions = findSmartClipMoments(transcriptSegments, {
      maxClips: targetClipCount,
      quota: targetClipCount,
      preferredDurationSec: Number(clipLengthSec) || 45,
      minDurationSec: Number(minDurationSec) || 25,
      maxDurationSec: Number(maxDurationSec) || 90,
      videoDurationSec: effectiveVideoDuration,
      metadata: payload.metadata,
    });

    // Guaranteed quota fulfillment: moments are already sorted by score descending.
    // NEVER filter out moments with score >= 80 if it drops final count below quota.
    suggestions = allSuggestions.slice(0, targetClipCount);

  // Fallback 2: transcript grouping or time windows
  if (!suggestions.length) {
    const clipDuration = Math.max(15, Number(clipLengthSec) || 30);
    const videoDur = Number(videoDurationSec) || 0;

    if (transcriptSegments.length > 0) {
      const used = new Set();
      let groupStart = null;
      let groupEnd = null;
      let groupText = [];

      const pushGroup = () => {
        if (groupStart !== null && groupEnd > groupStart) {
          suggestions.push({
            startSec: groupStart,
            endSec: Math.min(groupEnd, groupStart + clipDuration),
            start: secondsToTime(groupStart),
            end: secondsToTime(Math.min(groupEnd, groupStart + clipDuration)),
            durationSec: Math.min(groupEnd, groupStart + clipDuration) - groupStart,
            score: 35,
            title: getClipTitleFromText(groupText.join(" ")),
            reason: "transcript segment",
            signals: ["transcript segment"],
            previewText: groupText.join(" ").slice(0, 260),
            text: groupText.join(" "),
          });
        }
      };

      for (const seg of transcriptSegments) {
        if (suggestions.length >= targetClipCount) break;
        if (used.has(seg)) continue;
        if (groupStart === null || seg.start - groupEnd > 5) {
          pushGroup();
          groupStart = seg.start;
          groupEnd = seg.end;
          groupText = [seg.text || ""];
        } else {
          groupEnd = Math.max(groupEnd, seg.end);
          groupText.push(seg.text || "");
        }
        used.add(seg);
      }
      pushGroup();
    }

    if (!suggestions.length && videoDur > 0) {
      for (let i = 0; i < targetClipCount; i++) {
        const startSec = Math.max(0, Math.floor((videoDur / (targetClipCount + 1)) * (i + 1)) - Math.floor(clipDuration / 2));
        const endSec = Math.min(videoDur, startSec + clipDuration);
        if (endSec <= startSec) continue;
        suggestions.push({
          startSec,
          endSec,
          start: secondsToTime(startSec),
          end: secondsToTime(endSec),
          durationSec: endSec - startSec,
          score: 30,
          title: `Moment at ${secondsToTime(startSec)}`,
          reason: "time-based fallback",
          signals: ["time-based"],
          previewText: "",
          text: "",
        });
      }
    }
  }
  }

  if (!suggestions.length) {
    return {
      success: true,
      source: "transcript",
      segmentCount: transcriptSegments.length,
      suggestions: [],
      clips: [],
      message: "No suitable clip moments found in this video.",
    };
  }

  onProgress(45, "Moments selected");

  if (await isCancelled()) throw new Error("Job cancelled by user");

  const clips = [];
  fs.mkdirSync(exportsDir, { recursive: true });

  // Step 3: Individual Trimmed Clip Acquisition & Generation (if YouTube)
  if (normalizedSourceType === "youtube") {
    const clipSession = createYouTubeClipSession({
      sourceUrl, sourceDir: workspace.sourceDir, isCancelled,
      videoDurationSec: Number(payload.metadata?.duration || videoDurationSec) || 0,
      singleWindow: suggestions.length === 1,
      onFallback: () => onProgress(45, "Preparing the source video with an alternate downloader..."),
    });
    let titleTranscriptionMs = 30000;
    let sourceErrorCode;
    try {
    for (let i = 0; i < suggestions.length; i++) {
      if (await isCancelled()) throw new Error("Job cancelled by user");

      // Requirement 2: 4-second cool-down between clips to prevent tripping RapidAPI rate limit
      if (i > 0) {
        console.log(`[SmartGenerationService] Cooling down 4s before requesting clip ${i + 1}...`);
        await new Promise((res) => setTimeout(res, 4000));
      }

      const progressPercent = Math.round(45 + (i / suggestions.length) * 50);
      onProgress(progressPercent, `Downloading & clipping moment ${i + 1} of ${suggestions.length}...`);

      const suggestion = suggestions[i];
      const startSec = Number(suggestion.startSec != null ? suggestion.startSec : timeToSeconds(suggestion.start || "00:00:00"));
      const endSec = Number(suggestion.endSec != null ? suggestion.endSec : timeToSeconds(suggestion.end || "00:00:30"));

      try {
        const result = await clipSession.generate({
          sourceUrl,
          inputPath: sourceUrl,
          clip: { startTime: startSec, endTime: endSec },
          startTime: secondsToTime(startSec),
          endTime: secondsToTime(endSec),
          aspectRatio: aspectRatio || "9:16",
          dualView: dualView || null,
          autoFacecam: payload.metadata?.creatorAutoFacecam === true,
          outputDir: workspace.clipsDir,
          jobId: generationJobId,
        });

        let clipTranscript = [];
        if (suggestion.reason === "time-based fallback" && titleTranscriptionMs > 0) {
          const started = Date.now();
          clipTranscript = await getLocalSmartTranscript(result.outputPath, started + titleTranscriptionMs).catch(() => []);
          titleTranscriptionMs -= Date.now() - started;
          if (await isCancelled()) throw new Error("Job cancelled by user");
          const title = getClipTitleFromText(clipTranscript.map((segment) => segment.text).join(" "));
          if (title) suggestion.title = title;
        }

        // Ensure clip is also present in exportsDir for global downloads/views
        const targetExportPath = path.join(exportsDir, result.fileName);
        if (fs.existsSync(result.outputPath) && result.outputPath !== targetExportPath) {
          try {
            fs.copyFileSync(result.outputPath, targetExportPath);
          } catch (copyErr) {
            console.warn(`[SmartGenerationService] Failed copying clip to exportsDir:`, copyErr.message);
          }
        }

        const storageUrl = await persistGeneratedClip(result, {
          userId, generationJobId, index: i,
          onSaving: () => onProgress(progressPercent, `Saving clip ${i + 1} to cloud storage...`),
        });

        const clipCaptions = Array.isArray(transcriptSegments) && transcriptSegments.length
          ? transcriptSegments
              .filter((seg) => seg && seg.end > startSec && seg.start < endSec)
              .map((seg) => ({
                start: Math.max(0, Number((seg.start - startSec).toFixed(3))),
                end: Math.max(0.1, Number((seg.end - startSec).toFixed(3))),
                text: seg.text,
                words: Array.isArray(seg.words)
                  ? seg.words
                      .filter((w) => w && w.end > startSec && w.start < endSec)
                      .map((w) => ({
                        ...w,
                        start: Math.max(0, Number((w.start - startSec).toFixed(3))),
                        end: Math.max(0.05, Number((w.end - startSec).toFixed(3))),
                      }))
                  : undefined,
              }))
          : clipTranscript;

        const clipPayload = buildSmartGeneratedClipPayload(result, suggestion, normalizedSourceType, {
          storageUrl,
          captions: clipCaptions,
        });
        clips.push(clipPayload);
        if (onClipGenerated) {
          try { await onClipGenerated(clipPayload, clips); } catch (e) {}
        }
      } catch (clipErr) {
        if (clipErr.message === "Job cancelled by user") throw clipErr;
        console.error(`[SmartGenerationService][Job ${generationJobId}] Moment ${i + 1} processing error:`, clipErr.message || clipErr);
        if (clipErr.code === "YOUTUBE_SOURCE_EXHAUSTED") {
          sourceErrorCode = clipErr.cause?.code;
          break;
        }
        // Requirement 4: Do not abort entire job if other clips succeeded or can succeed
      }
    }

    } finally {
      clipSession.dispose();
    }

    // Requirement 4: Partial success preservation (if 2 out of 3 clips succeed, return success)
    if (clips.length > 0) {
      console.log(
        `[SmartGenerationService][Job ${generationJobId}] ✅ Generated ${clips.length}/${suggestions.length} clips successfully.`
      );
    } else {
      console.error(`[SmartGenerationService][Job ${generationJobId}] All clips failed for YouTube source.`);
      const details = {
        YOUTUBE_INFO_DURATION_LIMIT: "This YouTube video exceeds the backup downloader's standard duration limit.",
        YOUTUBE_INFO_RATE_LIMIT: "The YouTube download provider reached its request limit. Try again later.",
        YOUTUBE_INFO_TIMEOUT: "The backup downloader ran out of time preparing or transferring this video. Try again later.",
      }[sourceErrorCode] || "Unable to download video clips from YouTube.";
      return {
        success: false,
        needsUpload: true,
        error: "YOUTUBE_CLIP_FAILED",
        details,
        message: details,
        suggestions,
        clips: [],
      };
    }
  } else {
    // Step 4: Local Upload Rendering
    let effectiveInputPath = resolveSmartInputVideo(inputPath);
    let downloadedRemoteSource = null;

    try {
      // If local path is missing on this worker instance, check if remote storageUrl was passed
      if (!effectiveInputPath && (sourceUrl || (inputPath && inputPath.startsWith("http")))) {
        const remoteSourceUrl = sourceUrl || inputPath;
        console.log(`[SmartGenerationService][Job ${generationJobId}] Uploaded file not found locally. Streaming from remote URL: ${remoteSourceUrl.slice(0, 80)}...`);
        onProgress(48, "Downloading source video from storage...");
        downloadedRemoteSource = path.join(workspace.sourceDir, `source_${Date.now()}.mp4`);
        const { streamRemoteVideoToFile } = require("./youtubeDownloader");
        await streamRemoteVideoToFile(remoteSourceUrl, downloadedRemoteSource);
        effectiveInputPath = downloadedRemoteSource;
      }

      if (!effectiveInputPath) {
        throw new Error("Input video file could not be found or retrieved for processing.");
      }

      // Requirement 29: Verify uploaded video duration matches maximum required timestamp
      try {
        const uploadedDuration = await probeVideoDuration(effectiveInputPath);
        if (uploadedDuration > 0) {
          const maxRequiredSec = Math.max(
            ...suggestions.map((s) => Number(s.endSec || timeToSeconds(s.end || 0)))
          );
          if (maxRequiredSec > uploadedDuration + 5) {
            throw new Error(
              `The uploaded video does not match the selected clip timestamps (video duration is ${Math.round(uploadedDuration)}s, but clips require up to ${Math.round(maxRequiredSec)}s). Please upload the complete source video.`
            );
          }
        }
      } catch (probeErr) {
        if (probeErr.message.includes("does not match the selected clip timestamps")) {
          throw probeErr;
        }
        console.warn(`[SmartGenerationService][Job ${generationJobId}] Video duration probe warning:`, probeErr.message);
      }

      for (let i = 0; i < suggestions.length; i++) {
        if (await isCancelled()) throw new Error("Job cancelled by user");

        const progressPercent = Math.round(55 + (i / suggestions.length) * 40);
        onProgress(progressPercent, `Generating clip ${i + 1} of ${suggestions.length}...`);

        const suggestion = suggestions[i];
        const startSec = Number(suggestion.startSec || timeToSeconds(suggestion.start || "00:00:00"));
        const endSec = Number(suggestion.endSec || timeToSeconds(suggestion.end || "00:00:30"));

        const result = await smartGenerateClip({
          inputPath: effectiveInputPath,
          startTime: secondsToTime(startSec),
          endTime: secondsToTime(endSec),
          aspectRatio: aspectRatio || "9:16",
          dualView: dualView || null,
          autoFacecam: payload.metadata?.creatorAutoFacecam === true,
          outputDir: workspace.clipsDir,
          jobId: generationJobId,
        });

        // Ensure clip is also present in exportsDir for global downloads/views
        const targetExportPath = path.join(exportsDir, result.fileName);
        if (fs.existsSync(result.outputPath) && result.outputPath !== targetExportPath) {
          try {
            fs.copyFileSync(result.outputPath, targetExportPath);
          } catch (copyErr) {
            console.warn(`[SmartGenerationService] Failed copying clip to exportsDir:`, copyErr.message);
          }
        }

        const storageUrl = await persistGeneratedClip(result, {
          userId, generationJobId, index: i,
          onSaving: () => onProgress(progressPercent, `Saving clip ${i + 1} to cloud storage...`),
        });

        const localClipCaptions = Array.isArray(transcriptSegments) && transcriptSegments.length
          ? transcriptSegments
              .filter((seg) => seg && seg.end > startSec && seg.start < endSec)
              .map((seg) => ({
                start: Math.max(0, Number((seg.start - startSec).toFixed(3))),
                end: Math.max(0.1, Number((seg.end - startSec).toFixed(3))),
                text: seg.text,
                words: Array.isArray(seg.words)
                  ? seg.words
                      .filter((w) => w && w.end > startSec && w.start < endSec)
                      .map((w) => ({
                        ...w,
                        start: Math.max(0, Number((w.start - startSec).toFixed(3))),
                        end: Math.max(0.05, Number((w.end - startSec).toFixed(3))),
                      }))
                  : undefined,
              }))
          : [];

        clips.push(buildSmartGeneratedClipPayload(result, suggestion, normalizedSourceType, {
          storageUrl,
          captions: localClipCaptions,
        }));
      }
    } finally {
      if (downloadedRemoteSource) {
        cleanupFile(downloadedRemoteSource);
      }
    }
  }

  if (await isCancelled()) throw new Error("Job cancelled by user");

  onProgress(98, "Finalizing generated clips...");

  return {
    success: true,
    source: "transcript",
    segmentCount: transcriptSegments.length,
    minScore: safeMinScore,
    suggestions,
    clips,
  };
}

module.exports = {
  timeToSeconds,
  secondsToTime,
  ensureValidClipWindow,
  cleanSmartClipError,
  vttTimeToSeconds,
  parseTranscriptVtt,
  getFallbackSegmentsFromVideoMeta,
  getYouTubeSmartTranscript,
  resolveSmartInputVideo,
  generateFallbackSegments,
  getLocalSmartTranscript,
  downloadVideoViaRapidApi,
  buildSmartGeneratedClipPayload,
  probeVideoDuration,
  runSmartGeneration,
};
