const {enabled,createOwnedGenerationJob,asyncHandler,lockCustomer} = require("../middleware/customerAuth");
const { queueFailure } = require("../queue/redisBudget");
const express = require("express");
const { randomUUID } = require("node:crypto");
const axios = require("axios");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const {
  rootDir,
  uploadsDir,
  captionsDir,
  exportsDir,
  projectsFile,
} = require("../utils/paths");
const prisma = require("../lib/prisma");
const { addGenerationJob } = require("../queue/generationQueue");
const {
  smartGenerateClip,
  terminateJobProcess,
} = require("../services/smartClipService");
const { getPythonCandidates } = require("../utils/pythonRuntime");
const { findSmartClipMoments } = require("../services/smartClipRanker");
const {
  isValidYouTubeUrl,
  extractYouTubeId,
  cleanupFile,
  resolveYouTubeCookieFile,
} = require("../services/youtubeDownloader");
const {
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
} = require("../services/smartGenerationService");

const router = express.Router();

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const safeOriginal = file.originalname.replace(/[^\w.\-]/g, "_");
    cb(null, `${Date.now()}_${safeOriginal}`);
  },
});

const MAX_PORTFOLIO_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB portfolio demo limit

const upload = multer({
  storage,
  limits: { fileSize: MAX_PORTFOLIO_UPLOAD_BYTES },
  fileFilter: (req, file, cb) => {
    const allowed = [".mp4", ".mov", ".mkv", ".webm"];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowed.includes(ext)) return cb(new Error("Only MP4, MOV, MKV, WEBM files are allowed"));
    cb(null, true);
  },
});

const THIRTY_ONE_DAYS_MS = 31 * 24 * 60 * 60 * 1000;

function readProjects({ keepSaved = false } = {}) {
  try {
    if (!fs.existsSync(projectsFile)) return [];
    const raw = fs.readFileSync(projectsFile, "utf8");
    const data = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(data)) return [];

    if (keepSaved) return data;
    const now = Date.now();
    const fresh = data.filter((project) => {
      const dateVal = project.updatedAt || project.createdAt;
      if (!dateVal) return true;
      const ts = new Date(dateVal).getTime();
      if (!ts || isNaN(ts)) return true;
      return (now - ts) <= THIRTY_ONE_DAYS_MS;
    });

    if (fresh.length !== data.length) {
      writeProjects(fresh);
    }
    return fresh;
  } catch {
    return [];
  }
}

function writeProjects(projects) {
  fs.writeFileSync(projectsFile, JSON.stringify(projects, null, 2), "utf8");
}

function upsertProject(project) {
  const projects = readProjects();
  const id = String(project.id || `project_${Date.now()}`);
  const now = new Date().toISOString();
  const payload = {
    ...project,
    id,
    updatedAt: now,
    createdAt: project.createdAt || now,
  };
  const index = projects.findIndex((item) => String(item.id) === id);
  if (index >= 0) projects[index] = { ...projects[index], ...payload };
  else projects.unshift(payload);
  writeProjects(projects.slice(0, 100));
  return payload;
}

function saveProject(project) {
  let projects = [];
  try {
    if (fs.existsSync(projectsFile)) {
      const raw = fs.readFileSync(projectsFile, "utf8");
      projects = raw ? JSON.parse(raw) : [];
    }
  } catch { projects = []; }
  projects.push(project);
  fs.writeFileSync(projectsFile, JSON.stringify(projects, null, 2), "utf8");
}

// ── Routes ───────────────────────────────────────────────────────────────────

router.post("/upload", (req, res) => {
  upload.single("video")(req, res, async (err) => {
    try {
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(400).json({
            error: "The upload limit is 100 MB. Choose a smaller video or export a shorter excerpt.",
          });
        }
        return res.status(400).json({ error: `Upload error: ${err.message}` });
      }
      if (err) return res.status(400).json({ error: err.message || "Upload failed" });
      if (!req.file) return res.status(400).json({ error: "No video file received" });

      // If Cloudinary is configured, store uploaded source durably in the cloud
      let storageUrl = null;
      if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
        try {
          const { uploadVideoToCloudinary } = require("../services/storage/cloudinaryStorageService");
          const cloudRes = await uploadVideoToCloudinary(req.file.path, {
            folder: "clipflow/uploads",
            publicId: `upload_${Date.now()}`,
          });
          storageUrl = cloudRes.secureUrl;
          console.log(`[Upload] Video uploaded durably to Cloudinary: ${storageUrl}`);
        } catch (cloudErr) {
          console.warn("[Upload] Cloudinary upload notice (using local file):", cloudErr.message);
        }
      }

      const project = {
        userId: enabled() ? req.user.id : undefined,
        id: Date.now().toString(),
        source: "upload",
        sourceType: "upload",
        originalName: req.file.originalname,
        fileName: req.file.filename,
        filePath: req.file.path,
        storageUrl,
        size: req.file.size,
        mimeType: req.file.mimetype,
        createdAt: new Date().toISOString(),
      };

      saveProject(project);
      return res.json({ message: "Upload successful", project });
    } catch (error) {
      console.error("UPLOAD ROUTE ERROR:", error);
      return res.status(500).json({ error: "Internal upload error", details: error.message });
    }
  });
});

router.post("/smart-suggest", async (req, res) => {
  try {
    const { sourceType, inputPath, sourceUrl, segments, maxClips, clipLengthSec, minDurationSec, maxDurationSec } = req.body || {};

    let transcriptSegments = [];
    if (Array.isArray(segments) && segments.length) transcriptSegments = segments;
    else if (sourceType === "youtube") transcriptSegments = await getYouTubeSmartTranscript(sourceUrl);
    else transcriptSegments = await getLocalSmartTranscript(inputPath);

    const suggestions = findSmartClipMoments(transcriptSegments, {
      maxClips: Number(maxClips) || 5,
      preferredDurationSec: Number(clipLengthSec) || 45,
      minDurationSec: Number(minDurationSec) || 25,
      maxDurationSec: Number(maxDurationSec) || 90,
    });

    return res.json({ success: true, source: "transcript", segmentCount: transcriptSegments.length, suggestions });
  } catch (error) {
    console.error("SMART SUGGEST ERROR:", error);
    return res.status(500).json({ error: "Smart clip suggestion failed", details: error.message, suggestions: [] });
  }
});

router.get("/diag", async (req, res) => {
  const videoId = req.query.id || "1_t6l6ObfRc";
  const rapidApiKey = (process.env.RAPIDAPI_KEY || "").trim();
  const rawRapidApiHost = (process.env.RAPIDAPI_HOST || "youtube-video-fast-downloader-24-7.p.rapidapi.com").trim();
  const rapidApiHost = rawRapidApiHost
    .replace(/^(?:x-)?rapidapi-host:\s*/i, "")
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .trim() || "youtube-video-fast-downloader-24-7.p.rapidapi.com";

  const results = {
    rapidApiKeyConfigured: !!rapidApiKey,
    rapidApiKeyLength: rapidApiKey.length,
    rapidApiKeyPrefix: rapidApiKey ? rapidApiKey.slice(0, 5) + "..." : null,
    rawRapidApiHost,
    sanitizedRapidApiHost: rapidApiHost,
    testVideoId: videoId,
    fastDownloaderTest: null,
    ytstreamTest: null,
  };

  if (!rapidApiKey) {
    results.fastDownloaderTest = { error: "RAPIDAPI_KEY environment variable is not configured." };
    return res.json(results);
  }

  // Test 1: Probe candidate endpoints on rapidApiHost
  const probePaths = [
    "/",
    `/video/${videoId}`,
    `/download/${videoId}`,
    `/download_video/${videoId}`,
    `/dl?id=${videoId}`,
    `/api/video/${videoId}`,
    `/info/${videoId}`,
  ];

  results.hostProbe = {};
  for (const p of probePaths) {
    try {
      const probeRes = await axios.get(`https://${rapidApiHost}${p}`, {
        headers: {
          "x-rapidapi-host": rapidApiHost,
          "x-rapidapi-key": rapidApiKey,
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        timeout: 8000,
      });
      results.hostProbe[p] = {
        status: probeRes.status,
        data: probeRes.data,
      };
    } catch (pErr) {
      results.hostProbe[p] = {
        status: pErr.response?.status || "ERR",
        message: pErr.response?.data?.message || pErr.response?.data || pErr.message,
      };
    }
  }

  // Test 2: FAST Downloader quality endpoint
  try {
    const qUrl = `https://${rapidApiHost}/get_available_quality/${videoId}`;
    const qRes = await axios.get(qUrl, {
      headers: {
        "x-rapidapi-host": rapidApiHost,
        "x-rapidapi-key": rapidApiKey,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
      timeout: 10000,
    });
    results.fastDownloaderTest = {
      status: qRes.status,
      qualityCount: Array.isArray(qRes.data) ? qRes.data.length : 0,
      data: qRes.data,
    };
  } catch (err) {
    results.fastDownloaderTest = {
      error: err.message,
      status: err.response?.status,
      data: err.response?.data,
    };
  }

  // Test 3: ytstream endpoint
  try {
    const ytUrl = `https://ytstream-download-youtube-videos.p.rapidapi.com/dl?id=${videoId}`;
    const ytRes = await axios.get(ytUrl, {
      headers: {
        "x-rapidapi-host": "ytstream-download-youtube-videos.p.rapidapi.com",
        "x-rapidapi-key": rapidApiKey,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
      timeout: 10000,
    });
    results.ytstreamTest = {
      status: ytRes.status,
      formatCount: ytRes.data?.formats?.length || 0,
    };
  } catch (err) {
    results.ytstreamTest = {
      error: err.message,
      status: err.response?.status,
      data: err.response?.data,
    };
  }

  // Test 4: RapidAPI FAST Downloader test
  if (req.query.testDownload === "1") {
    try {
      const t0 = Date.now();
      const downloadedPath = await downloadVideoViaRapidApi(`https://www.youtube.com/watch?v=${videoId}`);
      results.downloadTest = {
        success: true,
        provider: "RapidAPI FAST Downloader",
        timeSec: ((Date.now() - t0) / 1000).toFixed(1),
        path: downloadedPath,
        size: fs.existsSync(downloadedPath) ? fs.statSync(downloadedPath).size : 0,
      };
      cleanupFile(downloadedPath);
    } catch (err) {
      results.downloadTest = {
        success: false,
        provider: "RapidAPI FAST Downloader",
        error: err.message,
      };
    }
  }

  return res.json(results);
});

router.get("/generation-health", async (req, res) => {
  try {
    const defaultRedis = require("../lib/redis");
    const { WORKER_HEARTBEAT_KEY, GENERATION_QUEUE_NAME } = require("../queue/generationConstants");
    const heartbeatVal = await defaultRedis.get(WORKER_HEARTBEAT_KEY);
    const workerRecentlySeen = Boolean(heartbeatVal);
    const heartbeatAgeSec = heartbeatVal ? Math.round((Date.now() - Number(heartbeatVal)) / 1000) : null;

    return res.json({
      ok: true,
      redisConfigured: true,
      queueReachable: true,
      generationWorkerRecentlySeen: workerRecentlySeen,
      lastWorkerHeartbeatAgoSeconds: heartbeatAgeSec,
      queueName: GENERATION_QUEUE_NAME,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      redisConfigured: false,
      queueReachable: false,
      generationWorkerRecentlySeen: false,
      error: err.message,
    });
  }
});

router.post("/smart-generate", async (req, res) => {
  try {
    const {
      sourceType, inputPath, sourceUrl, storageUrl, segments,
      maxClips, minScore, clipLengthSec, minDurationSec,
      maxDurationSec, aspectRatio, videoDurationSec,
      dualView,
    } = req.body || {};

    const normalizedSourceType = sourceType === "youtube" ? "youtube" : "upload";

    if (normalizedSourceType === "youtube" && (!sourceUrl || !isValidYouTubeUrl(sourceUrl))) {
      return res.status(400).json({ error: "Valid YouTube source URL is required." });
    }
    if (normalizedSourceType !== "youtube" && !inputPath) {
      return res.status(400).json({ error: "Input video file is required." });
    }
    if (dualView) {
      const validCrop = (crop) => crop && [crop.x, crop.y, crop.width, crop.height].every(Number.isFinite) &&
        crop.x >= 0 && crop.y >= 0 && crop.width >= 0.04 && crop.height >= 0.04 &&
        crop.x + crop.width <= 1 && crop.y + crop.height <= 1;
      const validPosition = crop => !crop?.position || ([crop.position.x,crop.position.y].every(Number.isFinite) && crop.position.x >= 0 && crop.position.y >= 0 && crop.position.x <= 1 && crop.position.y <= 1);
      if (!validCrop(dualView.main) || [dualView.inset,dualView.inset2].some(crop => crop && (!validCrop(crop) || !validPosition(crop)))) {
        return res.status(400).json({ error: "Each crop region must be inside the video frame and at least 4% of its size." });
      }
    }

    const resolvedRemoteUrl = normalizedSourceType === "youtube" ? sourceUrl : (storageUrl || null);

    // 1. Create persistent GenerationJob record in PostgreSQL/Prisma
    const job = await createOwnedGenerationJob({
      data: {
        userId: enabled() ? req.user.id : null,
        sourceType: normalizedSourceType,
        sourceUrl: resolvedRemoteUrl,
        inputPath: normalizedSourceType !== "youtube" ? inputPath : null,
        status: "QUEUED",
        progress: 0,
        stage: "Waiting for generation worker...",
        requestJson: {
          sourceType: normalizedSourceType,
          inputPath: normalizedSourceType !== "youtube" ? inputPath : null,
          sourceUrl: resolvedRemoteUrl,
          segments: Array.isArray(segments) ? segments : null,
          maxClips: Number(maxClips) || 6,
          minScore: Number(minScore) || 50,
          clipLengthSec: Number(clipLengthSec) || 45,
          minDurationSec: Number(minDurationSec) || 25,
          maxDurationSec: Number(maxDurationSec) || 90,
          aspectRatio: aspectRatio || "9:16",
          dualView: dualView || null,
          videoDurationSec: Number(videoDurationSec) || 0,
          metadata: req.body?.metadata || (videoDurationSec ? { duration: Number(videoDurationSec) } : null),
        },
      },
    });

    // 2. Enqueue job into BullMQ
    try {
      await addGenerationJob(job.id);
    } catch (enqueueError) {
      const failure = queueFailure(enqueueError);
      console.error(`[SmartGenerate] Failed to add job ${job.id} to BullMQ:`, enqueueError.message);
      await prisma.generationJob.update({
        where: { id: job.id },
        data: {
          status: "FAILED",
          stage: "Failed to queue job",
          errorMessage: failure.message,
          completedAt: new Date(),
        },
      });
      return res.status(failure.status).json({
        error: failure.message,
        details: failure.message,
        code: failure.code,
      });
    }

    console.log(`[SmartGenerate] Enqueued background generation job: ${job.id} (${normalizedSourceType})`);

    // 3. Return immediately with 202 Accepted (Browser/HTTP request does NOT own the job lifecycle)
    return res.status(202).json({
      success: true,
      jobId: job.id,
      status: "QUEUED",
      progress: 0,
      stage: "Waiting for generation worker...",
    });
  } catch (error) {
    console.error("[POST /smart-generate] Failed to queue generation job:", error);
    return res.status(500).json({
      error: "Failed to queue smart clip generation",
      details: error.message,
    });
  }
});

router.get("/status/:jobId", async (req, res) => {
  try {
    const { jobId } = req.params;
    if (!jobId || typeof jobId !== "string") {
      return res.status(400).json({ error: "Valid job ID is required" });
    }

    const job = await prisma.generationJob.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      return res.status(404).json({ error: "Generation job not found" });
    }

    const resultClips = job.resultJson?.clips || [];
    const suggestions = job.suggestionsJson || [];

    return res.json({
      success: true,
      status: job.status.toLowerCase(),
      progress: job.progress,
      stage: job.stage || "",
      message: job.stage || "",
      clips: resultClips,
      suggestions,
      job: {
        id: job.id,
        status: job.status,
        progress: job.progress,
        stage: job.stage || "",
        message: job.stage || "",
        clips: resultClips,
        suggestions,
        error: job.errorMessage || null,
        createdAt: job.createdAt,
        completedAt: job.completedAt,
      },
    });
  } catch (error) {
    console.error("[GET /status/:jobId] Error:", error);
    return res.status(500).json({ error: "Failed to fetch status" });
  }
});

router.get("/generation-jobs/:jobId", async (req, res) => {
  try {
    const { jobId } = req.params;
    if (!jobId || typeof jobId !== "string") {
      return res.status(400).json({ error: "Valid job ID is required" });
    }

    const job = await prisma.generationJob.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      return res.status(404).json({ error: "Generation job not found" });
    }

    const resultClips = job.resultJson?.clips || [];
    const suggestions = job.suggestionsJson || [];
    const isAwaitingUpload = job.status === "AWAITING_UPLOAD";
    const isUploadJob = job.sourceType === "upload";
    const youtubeSourceUrl =
      job.sourceType === "youtube"
        ? job.sourceUrl ||
          job.requestJson?.sourceUrl ||
          job.requestJson?.youtubeUrl ||
          null
        : null;
    const hasUploadSource = isUploadJob
      ? Boolean(
          job.inputPath ||
            job.requestJson?.inputPath ||
            job.requestJson?.originalFilename ||
            job.requestJson?.fileName
        )
      : false;
    const uploadFileName = isUploadJob
      ? job.requestJson?.originalFilename ||
        job.requestJson?.fileName ||
        "Uploaded video"
      : null;

    return res.json({
      success: true,
      status: job.status.toLowerCase(),
      progress: job.progress,
      stage: job.stage || "",
      message: job.stage || "",
      clips: resultClips,
      job: {
        id: job.id,
        status: job.status,
        progress: job.progress,
        stage: job.stage || "",
        message: job.stage || "",
        sourceType: job.sourceType || (youtubeSourceUrl ? "youtube" : "upload"),
        sourceUrl: youtubeSourceUrl,
        hasUploadSource,
        sourceName: uploadFileName,
        needsUpload: isAwaitingUpload,
        suggestions,
        clips: resultClips,
        error: job.errorMessage || null,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
      },
    });
  } catch (error) {
    console.error("[GET /generation-jobs/:jobId] Error fetching job:", error);
    return res.status(500).json({ error: "Failed to fetch job status" });
  }
});

router.post("/generation-jobs/:jobId/cancel", async (req, res) => {
  try {
    const { jobId } = req.params;
    if (!jobId) {
      return res.status(400).json({ error: "jobId is required" });
    }

    const job = await prisma.generationJob.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      return res.status(404).json({ error: "Generation job not found" });
    }

    if (["COMPLETED", "FAILED", "CANCELLED"].includes(job.status)) {
      return res.json({
        success: true,
        message: `Job is already ${job.status.toLowerCase()}`,
        status: job.status,
      });
    }

    // Terminate any active FFmpeg/Python child process belonging to this job
    terminateJobProcess(jobId);

    await prisma.generationJob.update({
      where: { id: jobId },
      data: {
        cancelRequestedAt: new Date(),
        status: "CANCELLED",
        stage: "Cancelled by user",
        completedAt: new Date(),
      },
    });

    return res.json({
      success: true,
      message: "Cancellation requested successfully",
      status: "CANCELLED",
    });
  } catch (error) {
    console.error("[POST /generation-jobs/:jobId/cancel] Error cancelling job:", error);
    return res.status(500).json({ error: "Failed to cancel generation job" });
  }
});

router.post("/generate", async (req, res) => {
  try {
    const { inputPath, sourceType, sourceUrl, startTime, endTime, aspectRatio } = req.body || {};

    if (!startTime || !endTime) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const normalizedSourceType = sourceType === "youtube" ? "youtube" : "upload";

    if (normalizedSourceType === "youtube" && (!sourceUrl || !isValidYouTubeUrl(sourceUrl))) {
      return res.status(400).json({ error: "Valid YouTube source URL is required" });
    }

    if (normalizedSourceType !== "youtube" && !inputPath) {
      return res.status(400).json({ error: "Input video file is required" });
    }

    ensureValidClipWindow(startTime, endTime);
    fs.mkdirSync(exportsDir, { recursive: true });

    let result;

    if (normalizedSourceType === "youtube") {
      result = await smartGenerateClip({
        sourceUrl,
        inputPath: sourceUrl,
        startTime,
        endTime,
        aspectRatio: aspectRatio || "9:16",
      });
    } else {
      result = await smartGenerateClip({
        inputPath,
        startTime,
        endTime,
        aspectRatio: aspectRatio || "9:16",
      });
    }

    const outputStat = fs.existsSync(result.outputPath) ? fs.statSync(result.outputPath) : null;
    const clipDurationSec = timeToSeconds(endTime) - timeToSeconds(startTime);

    return res.json({
      message: "Smart clip generated successfully",
      fileName: result.fileName,
      outputPath: result.outputPath,
      downloadUrl: `/api/files/download/${result.fileName}`,
      previewUrl: `/api/files/download/${result.fileName}`,
      startTime,
      endTime,
      duration: clipDurationSec,
      size: outputStat?.size || 0,
      sourceType: normalizedSourceType,
    });
  } catch (error) {
    console.error("SMART GENERATE ERROR:", error);
    return res.status(500).json({
      error: "Smart clip generation failed",
      details: cleanSmartClipError ? cleanSmartClipError(error) : error.message,
    });
  }
});


function projectSnapshot(row) {
  return {
    ...row.snapshot,
    id: row.id,
    userId: row.userId,
    durable: true,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function importLegacyProjects(userId) {
  const legacy = readProjects({ keepSaved: true })
    .filter(project => project.userId === userId && project.id);
  if (!legacy.length) return;
  const validDate = value => {
    const date = new Date(value || Date.now());
    return Number.isFinite(date.getTime()) ? date : new Date();
  };
  await prisma.savedProject.createMany({
    data: legacy.map(project => ({
      userId, id: String(project.id), snapshot: project,
      createdAt: validDate(project.createdAt),
      updatedAt: validDate(project.updatedAt || project.createdAt),
    })),
    skipDuplicates: true,
  });
}

router.get("/projects", asyncHandler(async (req, res) => {
  let projects;
  if (enabled()) {
    await importLegacyProjects(req.user.id);
    const rows = await prisma.savedProject.findMany({
      where: { userId: req.user.id, deletedAt: null },
      orderBy: { updatedAt: "desc" },
    });
    projects = rows.map(projectSnapshot);
  } else {
    projects = readProjects();
  }

  const summaries = projects.map(project => ({
    id: project.id,
    title: project.title || project.originalName || project.name || "Untitled Project",
    source: project.source || project.sourceType || "unknown",
    thumbnail: project.thumbnail || project.uploadedProject?.thumbnail || "",
    videoId: project.videoId || project.uploadedProject?.videoId || "",
    duration: project.duration || project.uploadedProject?.duration || 0,
    clipCount: Array.isArray(project.clips) ? project.clips.length : 0,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt || project.createdAt,
    durable: project.durable === true,
  })).sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));

  res.json({ success: true, projects: summaries });
}));

router.get("/projects/:id", asyncHandler(async (req, res) => {
  let project;
  if (enabled()) {
    await importLegacyProjects(req.user.id);
    const row = await prisma.savedProject.findFirst({
      where: { userId: req.user.id, id: req.params.id, deletedAt: null },
    });
    if (row) project = projectSnapshot(row);
  } else {
    project = readProjects().find(item => String(item.id) === req.params.id);
  }
  if (!project) return res.status(404).json({ error: "Project not found" });
  res.json({ success: true, project });
}));

router.post("/projects/save", asyncHandler(async (req, res) => {
  const {
    id, title, uploadedProject, clips, clipCaptions, captionStyle,
    videoDurationSeconds, selectedDuration,
  } = req.body || {};
  if (!uploadedProject && !Array.isArray(clips)) {
    return res.status(400).json({ error: "Nothing to save" });
  }
  if (id != null && (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id))) {
    return res.status(400).json({ error: "Invalid project ID" });
  }

  const snapshot = {
    title: title || uploadedProject?.originalName || uploadedProject?.title ||
      `Clip Project ${new Date().toLocaleDateString()}`,
    source: uploadedProject?.source || uploadedProject?.sourceType || "unknown",
    uploadedProject: uploadedProject || null,
    clips: Array.isArray(clips) ? clips : [],
    clipCaptions: clipCaptions || {},
    captionStyle: captionStyle || {},
    videoDurationSeconds: Number(videoDurationSeconds || uploadedProject?.duration || 0),
    selectedDuration: Number(selectedDuration || 30),
    thumbnail: uploadedProject?.thumbnail || "",
    videoId: uploadedProject?.videoId || "",
    duration: Number(videoDurationSeconds || uploadedProject?.duration || 0),
  };

  if (!enabled()) return res.json({ success: true, project: upsertProject({ ...snapshot, id }) });

  const userId = req.user.id;
  const projectId = id || randomUUID();
  await importLegacyProjects(userId);
  const row = await prisma.$transaction(async tx => {
    if ((await lockCustomer(tx, userId)).deletionRequestedAt) return null;
    const where = { userId_id: { userId, id: projectId } };
    const current = await tx.savedProject.findUnique({ where });
    if (current?.deletedAt) return null;
    return tx.savedProject.upsert({
      where,
      create: { userId, id: projectId, snapshot },
      update: { snapshot },
    });
  });
  if (!row) return res.status(404).json({ error: "Project not found" });
  res.json({ success: true, project: projectSnapshot(row) });
}));

router.patch("/projects/:id/captions", asyncHandler(async (req, res) => {
  if (!enabled()) return res.status(404).end();
  const { index, fileName, captions, captionStyle } = req.body || {};
  if (!Number.isInteger(index) || index < 0 || typeof fileName !== "string" ||
      !Array.isArray(captions) || !captionStyle || typeof captionStyle !== "object" ||
      Array.isArray(captionStyle)) {
    return res.status(400).json({ error: "Invalid caption edits" });
  }
  const userId = req.user.id;
  const updated = await prisma.$transaction(async tx => {
    if ((await lockCustomer(tx, userId)).deletionRequestedAt) return null;
    const where = { userId_id: { userId, id: req.params.id } };
    const row = await tx.savedProject.findUnique({ where });
    if (!row || row.deletedAt || row.snapshot.clips?.[index]?.fileName !== fileName) return null;
    return tx.savedProject.update({
      where,
      data: { snapshot: {
        ...row.snapshot,
        clipCaptions: { ...row.snapshot.clipCaptions, [index]: captions },
        captionStyle,
      } },
    });
  });
  if (!updated) return res.status(404).json({ error: "Project or clip not found" });
  res.json({ success: true });
}));

router.delete("/projects/:id", asyncHandler(async (req, res) => {
  if (enabled()) {
    const userId = req.user.id;
    await importLegacyProjects(userId);
    const { count } = await prisma.$transaction(async tx => {
      if ((await lockCustomer(tx, userId)).deletionRequestedAt) return { count: 0 };
      return tx.savedProject.updateMany({
        where: { userId, id: req.params.id, deletedAt: null },
        data: { deletedAt: new Date(), snapshot: {} },
      });
    });
    return res.json({ success: true, deleted: count });
  }
  const before = readProjects();
  const after = before.filter(item => String(item.id) !== req.params.id);
  writeProjects(after);
  res.json({ success: true, deleted: before.length - after.length });
}));

router.get("/cookies-status", (req, res) => {
  const resolved = resolveYouTubeCookieFile();
  const activePath = resolved.valid ? resolved.path : null;
  const configured = Boolean(activePath);
  const contents = activePath ? fs.readFileSync(activePath) : null;
  const authCookieCount = contents ? contents.toString("utf8").split(/\r?\n/).filter(line => {
    const fields = line.replace(/^#HttpOnly_/, "").split("\t");
    return /(?:^|\.)youtube\.com$/.test(fields[0] || "") && /^(?:SID|HSID|SSID|APISID|SAPISID|LOGIN_INFO|__Secure-[13]P(?:SID|APISID))$/.test(fields[5] || "");
  }).length : 0;
  return res.json({
    configured,
    source: activePath
      ? activePath.startsWith("/etc/secrets")
        ? "render-secret"
        : activePath.includes("env_cookies")
        ? "env"
        : "file"
      : "none",
    filename: activePath ? path.basename(activePath) : null,
    // Compare deployments without exposing session cookies or their contents.
    fingerprint: contents ? require("node:crypto").createHash("sha256").update(contents).digest("hex").slice(0, 12) : null,
    authCookieCount,
  });
});

router.post("/upload-cookies", express.json({ limit: "10mb" }), (req, res) => {
  try {
    const { cookiesText } = req.body || {};
    if (!cookiesText || typeof cookiesText !== "string" || cookiesText.trim().length < 20) {
      return res.status(400).json({ error: "No valid cookies data provided." });
    }

    const content = cookiesText.trim();
    if (
      !content.includes("youtube.com") &&
      !content.includes(".google.com") &&
      !content.includes("# Netscape")
    ) {
      return res.status(400).json({
        error: "File does not appear to contain Netscape YouTube/Google cookies.",
      });
    }

    const targetPath = path.join(rootDir, "cookies.txt");
    fs.writeFileSync(targetPath, content, "utf8");

    try {
      fs.writeFileSync(path.join(uploadsDir, "cookies.txt"), content, "utf8");
    } catch {}

    resetCookieQuarantine();

    return res.json({
      success: true,
      message: "YouTube cookies saved and activated successfully!",
      path: targetPath,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Failed to save cookies" });
  }
});

router.get("/suggest", (req, res) => {
  res.json({ message: "Use POST /api/clips/smart-suggest with a source video.", suggestions: [] });
});

router.get("/:idOrIndex", (req, res) => {
  try {
    const idOrIndex = String(req.params.idOrIndex || "").trim();
    if (!idOrIndex || ["diag", "generation-health", "cookies-status", "projects", "suggest"].includes(idOrIndex)) {
      return res.status(404).json({ error: "Not found" });
    }
    const isNum = /^\d+$/.test(idOrIndex);
    const idx = isNum ? parseInt(idOrIndex, 10) : null;

    // Check saved projects
    const projects = readProjects().filter(p => !enabled() || p.userId === req.user.id);
    for (const project of projects) {
      if (Array.isArray(project.clips)) {
        if (idx !== null && project.clips[idx]) {
          const clip = project.clips[idx];
          return res.json({
            success: true,
            clip,
            captions: clip.captions || [],
            segments: clip.captions || [],
          });
        }
        const found = project.clips.find(
          (c) => c && (String(c.id) === idOrIndex || c.fileName === idOrIndex)
        );
        if (found) {
          return res.json({
            success: true,
            clip: found,
            captions: found.captions || [],
            segments: found.captions || [],
          });
        }
      }
    }

    if (enabled()) return res.status(404).json({error:"Clip not found in your projects"});

    // Check exports directory for indexed mp4 files
    if (fs.existsSync(exportsDir)) {
      const files = fs
        .readdirSync(exportsDir)
        .filter((f) => f.endsWith(".mp4"))
        .sort((a, b) => {
          try {
            return fs.statSync(path.join(exportsDir, b)).mtimeMs - fs.statSync(path.join(exportsDir, a)).mtimeMs;
          } catch {
            return 0;
          }
        });

      if (idx !== null && files[idx]) {
        const fileName = files[idx];
        const clip = {
          id: `clip_${idx}`,
          index: idx,
          fileName,
          title: `Clip #${idx + 1}`,
          downloadUrl: `/api/files/download/${encodeURIComponent(fileName)}`,
          previewUrl: `/api/files/download/${encodeURIComponent(fileName)}`,
          outputPath: path.join(exportsDir, fileName),
        };
        return res.json({
          success: true,
          clip,
          captions: [],
          segments: [],
        });
      }

      const matchFile = files.find(
        (f) => f === idOrIndex || f.startsWith(idOrIndex) || f.includes(idOrIndex)
      );
      if (matchFile) {
        const clip = {
          id: matchFile,
          fileName: matchFile,
          title: matchFile,
          downloadUrl: `/api/files/download/${encodeURIComponent(matchFile)}`,
          previewUrl: `/api/files/download/${encodeURIComponent(matchFile)}`,
          outputPath: path.join(exportsDir, matchFile),
        };
        return res.json({
          success: true,
          clip,
          captions: [],
          segments: [],
        });
      }
    }

    return res.status(404).json({ success: false, error: "Clip not found" });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.readProjects = readProjects;
module.exports = router;
module.exports.readProjects = readProjects;
