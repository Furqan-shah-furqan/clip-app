const { workerOptions } = require("./redisBudget");
require("dotenv").config();
const { Worker, UnrecoverableError } = require("bullmq");
const { createRedisClient } = require("../lib/redis");
const prisma = require("../lib/prisma");
const {
  GENERATION_QUEUE_NAME,
  WORKER_HEARTBEAT_KEY,
  WORKER_HEARTBEAT_TTL_SEC,
  WORKER_HEARTBEAT_INTERVAL_MS,
} = require("./generationConstants");
const {
  runSmartGeneration,
  cleanSmartClipError,
  probeVideoDuration,
} = require("../services/smartGenerationService");
const { terminateJobProcess } = require("../services/smartClipService");
const { reconcileInterruptedJobs } = require("../services/generationRecoveryService");
const { liveJobAllowed, LIVE_BLOCKED_STAGE } = require("../services/creatorLiveService");
const { prepareLiveCapture, LIVE_ACCESS_ERRORS } = require("../services/liveCaptureService");
const { queueCreatorAutoPosts } = require("../services/creatorAutoPostService");
const { captionCreatorClip } = require("../services/creatorCaptionService");
const { recordActivity } = require('../services/creatorActivityService');
const { getJobWorkspace } = require("../utils/paths");
const fs = require("node:fs");

const concurrency = Math.max(
  1,
  parseInt(process.env.GENERATION_WORKER_CONCURRENCY || "1", 10)
);

console.log("[GenerationWorker] Starting...");

// Dedicated connection for the BullMQ Worker (handles blocking BRPOP/BLPOP commands)
const workerConnection = createRedisClient("GenerationWorker", "worker");
const heartbeatConnection = createRedisClient("GenerationHeartbeat", "worker");

// Track currently active GenerationJob ID for clean shutdown & recovery
let currentActiveJobId = null;

// ── Heartbeat Mechanism ───────────────────────────────────────────────────────
let heartbeatInterval = null;

async function sendWorkerHeartbeat() {
  try {
    await heartbeatConnection.set(
      WORKER_HEARTBEAT_KEY,
      String(Date.now()),
      "EX",
      WORKER_HEARTBEAT_TTL_SEC
    );
  } catch (err) {
    console.warn(`[GenerationWorker] Heartbeat write failed: ${err.message}`);
  }
}

async function startHeartbeat() {
  await sendWorkerHeartbeat();
  heartbeatInterval = setInterval(sendWorkerHeartbeat, WORKER_HEARTBEAT_INTERVAL_MS);
}

// ── Validate Database and Start Worker ────────────────────────────────────────
async function initWorker() {
  try {
    // 1. Verify Prisma database connectivity
    await prisma.$queryRaw`SELECT 1`;
    console.log("[GenerationWorker] Database ready");

    // 2. Verify Redis connectivity
    await heartbeatConnection.ping();
    console.log("[GenerationWorker] Redis ready");

    console.log(`[GenerationWorker] Queue: ${GENERATION_QUEUE_NAME}`);
    console.log(`[GenerationWorker] Concurrency: ${concurrency}`);

    // 3. Scan & reconcile interrupted jobs from previous server restarts
    await reconcileInterruptedJobs();

    // 4. Start worker heartbeat in Redis
    await startHeartbeat();
    console.log("[GenerationWorker] Heartbeat started");

    console.log("[GenerationWorker] Ready and waiting for jobs");
  } catch (err) {
    console.error(`[GenerationWorker] Startup check failed: ${err.message}`);
    process.exit(1);
  }
}

const generationWorker = new Worker(
  GENERATION_QUEUE_NAME,
  async (job) => {
    const { generationJobId } = job.data || {};

    if (!generationJobId) {
      throw new Error("Missing generationJobId in generation job payload");
    }

    console.log(`[GenerationWorker] Active job ${job.id} for GenerationJob ID: ${generationJobId}`);

    // 1. Fetch persistent GenerationJob from Prisma
    const dbJob = await prisma.generationJob.findUnique({
      where: { id: generationJobId },
    });

    // Handle Case B: BullMQ job exists but database record does not
    if (!dbJob) {
      console.warn(
        `[GenerationWorker] GenerationJob record ${generationJobId} not found in database. Removing stale queue job.`
      );
      return { skipped: true, reason: "Record not found in database" };
    }

    // A late queue delivery can arrive after the database job has ended.
    if (["COMPLETED", "FAILED"].includes(dbJob.status)) {
      return { skipped: true, reason: `Already ${dbJob.status.toLowerCase()}` };
    }

    if (dbJob.cancelRequestedAt || dbJob.status === "CANCELLED") {
      console.log(`[GenerationWorker] Job ${generationJobId} was cancelled before starting`);
      await prisma.generationJob.update({
        where: { id: generationJobId },
        data: {
          status: "CANCELLED",
          stage: "Cancelled by user",
          completedAt: new Date(),
        },
      });
      return { cancelled: true };
    }

    currentActiveJobId = generationJobId;

    // 2. Claim job immediately in database (Proves queue consumption)
    const attemptCount = (dbJob.attemptCount || 0) + 1;
      await prisma.generationJob.update({
        where: { id: generationJobId },
        data: {
          attemptCount,
          startedAt: dbJob.startedAt || new Date(),
          status: "TRANSCRIBING",
          stage: "Starting generation...",
          progress: 5,
          bullJobId: job.id,
        },
      });

    console.log(`[GenerationWorker] Job ${job.id} started (claimed in database as TRANSCRIBING)`);

    const isCancelled = async () => {
      const current = await prisma.generationJob.findUnique({
        where: { id: generationJobId },
        select: { cancelRequestedAt: true, status: true },
      });
      return Boolean(current?.cancelRequestedAt || current?.status === "CANCELLED" || !(await liveJobAllowed(dbJob)));
    };

    let lastProgressTime = Date.now();

    const onProgress = async (progressPercent, stageMessage) => {
      lastProgressTime = Date.now();
      console.log(
        `[GenerationWorker][${generationJobId}] [${progressPercent}%] ${stageMessage}`
      );

      let status = "RENDERING";
      if (progressPercent <= 25) status = "TRANSCRIBING";
      else if (progressPercent <= 45) status = "SELECTING_MOMENTS";
      else if (progressPercent <= 64 && stageMessage.toLowerCase().includes("download")) status = "DOWNLOADING";
      else if (progressPercent >= 98) status = "FINALIZING";

      try {
        await prisma.generationJob.update({
          where: { id: generationJobId },
          data: {
            progress: progressPercent,
            stage: stageMessage,
            status,
          },
        });
        await job.updateProgress(progressPercent);
        if (stageMessage.startsWith('Recording a ')) await recordActivity(dbJob.requestJson?.metadata?.creatorChannelId, `${generationJobId}:capture`, 'Capture started', stageMessage);
      } catch (err) {
        console.warn(
          `[GenerationWorker][${generationJobId}] Progress update failed:`,
          err.message
        );
      }
    };

    let capturedSource;
    try {
      // 3. Execute smart generation pipeline in isolated workspace
      const onClipGenerated = async (clip, allClips) => {
        try {
          await recordActivity(dbJob.requestJson?.metadata?.creatorChannelId, `${generationJobId}:clip:${allClips.length}`, 'Clip created', clip.title || `Clip ${allClips.length} created`);
          await prisma.generationJob.update({
            where: { id: generationJobId },
            data: {
              resultJson: { clips: allClips },
            },
          });
        } catch (err) {
          console.warn(`[GenerationWorker][${generationJobId}] Failed saving partial clip:`, err.message);
        }
      };

      const creatorMetadata = dbJob.requestJson?.metadata;
      const isCreatorJob = creatorMetadata?.creatorVideoId || creatorMetadata?.creatorLiveCaptureId;
      const savedClips = isCreatorJob && dbJob.resultJson?.creatorClipsRendered && dbJob.resultJson.clips;
      let payload = dbJob.requestJson;
      if (!savedClips && (creatorMetadata?.creatorLiveCaptureId || creatorMetadata?.creatorTestMode)) {
        payload = await prepareLiveCapture({ payload, sourceDir: getJobWorkspace(generationJobId).sourceDir, isCancelled, onProgress, testMode: payload.metadata.creatorTestMode === true });
        capturedSource = payload.inputPath;
        const duration = await probeVideoDuration(capturedSource);
        if (!(duration > 0)) throw new Error("The live section did not contain playable video.");
        payload.videoDurationSec = duration;
        payload.metadata.duration = duration;
      }
      const result = savedClips?.length
        ? { success: true, clips: savedClips, suggestions: dbJob.suggestionsJson }
        : await runSmartGeneration({
          generationJobId,
          userId: dbJob.userId,
          payload,
          onProgress,
          onClipGenerated,
          isCancelled,
        });

      // Creator uploads can be retried from the monitor when a source is unavailable.
      if (result.needsUpload && (!result.clips || result.clips.length === 0)) {
        if (isCreatorJob) {
          const failure = new Error(result.message || "Unable to download this creator upload.");
          failure.code = "CREATOR_SOURCE_UNAVAILABLE";
          throw failure;
        }
        console.log(
          `[GenerationWorker][${generationJobId}] YouTube direct download unavailable and 0 clips generated. Setting AWAITING_UPLOAD.`
        );
        await prisma.generationJob.update({
          where: { id: generationJobId },
          data: {
            status: "AWAITING_UPLOAD",
            stage:
              result.message ||
              "ClipFlow found the viral moments, but YouTube blocked automatic video download. Upload the source video to continue.",
            suggestionsJson: result.suggestions || [],
            errorMessage: null,
          },
        });
        return result;
      }

      if (isCreatorJob && !result.clips?.length) {
        throw new Error(result.message || "No clips could be generated from this creator upload.");
      }
      const resultJson = { clips: result.clips || [] };
      if (isCreatorJob) {
        resultJson.creatorCaptionPreset = creatorMetadata.creatorCaptionPreset || "random";
        resultJson.creatorClipsRendered = true;
        const checkpoint = () => prisma.generationJob.update({
          where: { id: generationJobId },
          data: { resultJson, suggestionsJson: result.suggestions || [] },
        });
        await checkpoint();
        await onProgress(99, "Adding captions to creator clips…");
        for (const [index, clip] of result.clips.entries()) {
          if (await isCancelled()) throw new Error("Job cancelled by user");
          try {
            result.clips[index] = await captionCreatorClip(clip, {
              userId: dbJob.userId, jobId: generationJobId, index,
              preference: resultJson.creatorCaptionPreset,
            });
          } catch (error) {
            clip.captionError = "Captions could not be added. Choose a caption preset on this upload to retry.";
            console.warn(`[GenerationWorker][${generationJobId}] Creator caption failed:`, error.message);
            await recordActivity(creatorMetadata.creatorChannelId, `${generationJobId}:caption:${index}`, "Captions need attention", clip.captionError).catch(() => {});
          }
          await checkpoint();
        }
      }
      // 5. Success: persist results to database
      console.log(
        `[GenerationWorker][${generationJobId}] Generated ${result.clips?.length || 0} clips successfully.`
      );

      await prisma.generationJob.update({
        where: { id: generationJobId },
        data: {
          status: "COMPLETED",
          progress: 100,
          stage: "Completed",
          suggestionsJson: result.suggestions || [],
          resultJson,
          completedAt: new Date(),
          errorMessage: null,
        },
      });

      await queueCreatorAutoPosts(generationJobId).catch(error => {
        console.warn(`[AutoPost] Queue recovery needed for ${generationJobId}:`, error.code || 'AUTO_POST_FAILED');
      });
      return result;
    } catch (err) {
      if (err.message === "Job cancelled by user") {
        console.log(`[GenerationWorker][${generationJobId}] Cancelled by user`);
        terminateJobProcess(generationJobId);
        await prisma.generationJob.update({
          where: { id: generationJobId },
          data: {
            status: "CANCELLED",
            stage: "Cancelled by user",
            completedAt: new Date(),
          },
        });
        return { cancelled: true };
      }

      const accessBlocked = LIVE_ACCESS_ERRORS.has(err.code);
      const cleanMsg = accessBlocked || err.code === "CREATOR_SOURCE_UNAVAILABLE" ? err.message
        : (dbJob.requestJson?.metadata?.creatorLiveCaptureId || dbJob.requestJson?.metadata?.creatorTestMode) && err.code === "LIVE_CAPTURE_FAILED"
        ? err.message : dbJob.requestJson?.metadata?.creatorLiveCaptureId && /^P[12]\d{3}$/.test(err.code || "")
          ? "The database is temporarily unavailable. The live section will retry."
          : cleanSmartClipError(err);
      const maxAttempts = job.opts.attempts || 3;
      const currentAttempt = (job.attemptsMade || 0) + 1;
      const isFinalAttempt = accessBlocked || currentAttempt >= maxAttempts;

      if (isFinalAttempt) {
        await recordActivity(dbJob.requestJson?.metadata?.creatorChannelId, `${generationJobId}:failed`, accessBlocked ? 'Source unavailable' : 'Failed', cleanMsg).catch(() => {});
        console.error(
          `[GenerationWorker][${generationJobId}] Final attempt ${currentAttempt}/${maxAttempts} failed: ${cleanMsg}`
        );
        await prisma.generationJob.update({
          where: { id: generationJobId },
          data: {
            status: "FAILED",
            errorMessage: cleanMsg.slice(0, 500),
            stage: accessBlocked ? LIVE_BLOCKED_STAGE : `Generation failed: ${cleanMsg.slice(0, 100)}`,
            completedAt: new Date(),
          },
        });
      } else {
        console.warn(
          `[GenerationWorker][${generationJobId}] Attempt ${currentAttempt}/${maxAttempts} failed. Re-queuing for retry... Error: ${cleanMsg}`
        );
        await prisma.generationJob.update({
          where: { id: generationJobId },
          data: {
            status: "QUEUED",
            stage: `Retrying (attempt ${currentAttempt + 1} of ${maxAttempts})...`,
            errorMessage: `Attempt ${currentAttempt} failed: ${cleanMsg.slice(0, 200)}`,
          },
        });
      }

      throw accessBlocked ? new UnrecoverableError(cleanMsg) : err;
    } finally {
      if (capturedSource) fs.rmSync(capturedSource, { force: true });
      currentActiveJobId = null;
    }
  },
  {
    ...workerOptions,
    // Live recording can occupy the worker for several minutes before rendering.
    lockDuration: 120000,
    connection: workerConnection,
    concurrency,
    maxStalledCount: 4,
    autorun: false,
  }
);

generationWorker.on("completed", (job) => {
  console.log(`[GenerationWorker] Job ${job.id} completed`);
});

generationWorker.on("failed", (job, err) => {
  console.error(
    `[GenerationWorker] Job ${job?.id} failed: ${err.message}`
  );
  // BullMQ can exhaust stalled attempts before invoking the processor again.
  if (job?.data?.generationJobId && job.deferredFailure) {
    prisma.generationJob.updateMany({
      where: { id: job.data.generationJobId, completedAt: null, cancelRequestedAt: null },
      data: {
        status: "FAILED",
        stage: "Generation interrupted",
        errorMessage: "Server restarts interrupted this batch. Any saved clips are still available.",
        completedAt: new Date(),
      },
    }).catch(error => console.warn("[GenerationWorker] Could not save stalled job status:", error.message));
  }
});

generationWorker.on("error", (err) => {
  console.error("[GenerationWorker] Worker error:", err.message);
});

// Graceful shutdown handling
let isShuttingDown = false;
const gracefulShutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[GenerationWorker] Received ${signal}. Closing worker gracefully...`);

  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
  }

  // If a job is actively processing, terminate its child process and record safe interrupted stage
  if (currentActiveJobId) {
    const interruptedJobId = currentActiveJobId;
    console.log(`[GenerationWorker] Interrupted active job: ${interruptedJobId}. Terminating FFmpeg/Python subprocesses...`);
    try {
      terminateJobProcess(interruptedJobId);
      await prisma.generationJob.update({
        where: { id: interruptedJobId },
        data: {
          stage: "Generation interrupted; will recover automatically.",
        },
      });
      console.log(`[GenerationWorker] Job ${interruptedJobId} saved with recovery stage.`);
    } catch (saveErr) {
      console.warn(`[GenerationWorker] Could not save interrupted stage for job ${interruptedJobId}:`, saveErr.message);
    }
  }

  try {
    await heartbeatConnection.del(WORKER_HEARTBEAT_KEY);
  } catch {}

  try {
    await generationWorker.close();
    console.log("[GenerationWorker] BullMQ worker closed successfully.");
    await prisma.$disconnect();
    console.log("[GenerationWorker] Prisma disconnected.");
    process.exit(0);
  } catch (err) {
    console.error("[GenerationWorker] Error during shutdown:", err.message);
    process.exit(1);
  }
};

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

initWorker().then(() => generationWorker.run()).catch(error => {
  console.error("[GenerationWorker] Failed to start queue processing:", error.message);
  process.exit(1);
});

module.exports = generationWorker;
