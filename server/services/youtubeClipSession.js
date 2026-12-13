const path = require("path");
const { smartGenerateClip } = require("./smartClipService");
const { downloadYouTubeSource, cleanupFile } = require("./youtubeDownloader");

// One instance per generation job. A full-source fallback is downloaded once,
// even when several moments fail, and is removed when the job finishes.
function createYouTubeClipSession({ sourceUrl, sourceDir, videoDurationSec, singleWindow = false,
  isCancelled = () => false,
  onFallback = () => {}, generate = smartGenerateClip, download = downloadYouTubeSource,
  cleanup = cleanupFile }) {
  const sourcePath = path.join(sourceDir, "quota_fallback_source.mp4");
  let limited = false;
  let sourcePromise;

  async function checkCancelled() {
    if (await isCancelled()) throw new Error("Job cancelled by user");
  }

  return {
    async generate(options) {
      await checkCancelled();
      if (!limited) {
        try { return await generate(options); }
        catch (err) {
          if (!["FAST_DOWNLOAD_LIMIT", "YOUTUBE_SOURCE_UNAVAILABLE"].includes(err.code)) throw err;
          limited = true;
        }
      }
      await checkCancelled();
      if (!sourcePromise) {
        onFallback();
        // Keep a rejected promise too: do not retry exhausted fallback providers
        // once per remaining moment in the same job.
        sourcePromise = Promise.resolve().then(async () => {
          const input = { sourceUrl, targetPath: sourcePath, skipFast: true, videoDurationSec };
          const start = Math.floor(options.clip?.startTime);
          const end = Math.ceil(options.clip?.endTime);
          if (singleWindow && videoDurationSec >= 1800 && start >= 0 &&
              end <= videoDurationSec && end > start && end - start <= 90) {
            try {
              const inputPath = await download({ ...input, clipWindow: { start, end } });
              return { inputPath, offset: start };
            } catch (error) {
              if (["YOUTUBE_INFO_DURATION_LIMIT", "YOUTUBE_INFO_RATE_LIMIT"].includes(error.code)) {
                input.hostedError = error;
              }
              await checkCancelled();
            }
          }
          return { inputPath: await download(input), offset: 0 };
        }).catch((cause) => {
          if (cause.message === "Job cancelled by user") throw cause;
          const error = new Error(cause.message, { cause });
          error.code = "YOUTUBE_SOURCE_EXHAUSTED";
          throw error;
        });
      }
      const { inputPath, offset } = await sourcePromise;
      await checkCancelled();
      // Only a verified snippet uses clip-relative times. Full sources keep the original offsets.
      const window = offset ? {
        startTime: options.clip.startTime - offset,
        endTime: options.clip.endTime - offset,
      } : {};
      return generate({ ...options, inputPath, ...window });
    },
    dispose() {
      if (sourcePromise) cleanup(sourcePath);
    },
  };
}

module.exports = { createYouTubeClipSession };
