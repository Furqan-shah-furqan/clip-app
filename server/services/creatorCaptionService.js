const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { createWriteStream } = require("node:fs");
const { pipeline } = require("node:stream/promises");
const { CAPTION_PRESETS, getPresetById } = require("../../public/captionPresets");
const { getLocalSmartTranscript } = require("./smartGenerationService");
const { burnSubtitles } = require("./ffmpegService");
const { isConfigured, openClip, uploadClip } = require("./storage/supabaseClipStorage");
const { allowedCaptionSource, restoreCaptionSource } = require("./captionSourceService");
const { exportsDir } = require("../utils/paths");

function selectPreset(preference, jobId, index) {
  if (preference !== "random") return getPresetById(preference);
  const sample = createHash("sha256").update(`${jobId}:${index}`).digest().readUInt32BE(0);
  return CAPTION_PRESETS[sample % CAPTION_PRESETS.length];
}

function groupCaptionWords(segments, wordsPerRow) {
  return segments.flatMap(segment => {
    if (!segment.text?.trim() || !(segment.end > segment.start)) return [];
    const words = segment.words?.filter(word => (word.word || word.text)?.trim() && word.end > word.start);
    const tokens = segment.text.trim().split(/\s+/);
    const step = (segment.end - segment.start) / tokens.length;
    const timed = words?.length ? words : tokens.map((word, index) => ({
      word, start: segment.start + index * step, end: segment.start + (index + 1) * step,
    }));
    const chunks = [];
    for (let i = 0; i < timed.length; i += wordsPerRow) {
      const group = timed.slice(i, i + wordsPerRow);
      chunks.push({
        start: Math.max(segment.start, group[0].start),
        end: Math.min(segment.end, group.at(-1).end),
        text: group.map(word => (word.word || word.text).trim()).join(" "),
      });
    }
    return chunks.filter(chunk => chunk.end > chunk.start);
  });
}

async function captionCreatorClip(clip, { userId, jobId, index, preference }) {
  const preset = selectPreset(preference, jobId, index);
  if (!preset) throw new Error("Choose one of ClipFlow’s caption presets.");
  if (clip.captionPreset === preset.id && clip.captionedFileName) return { ...clip, captionError: null };
  if (!isConfigured()) throw new Error("Private clip storage is unavailable.");

  const raw = clip.captionSource || {
    fileName: clip.fileName,
    storageUrl: clip.storageUrl || null,
  };
  if (!raw.fileName || path.basename(raw.fileName) !== raw.fileName) {
    throw new Error("The original clip file is unavailable.");
  }
  let inputPath = path.join(exportsDir, raw.fileName);
  let temporary;
  let output;
  try {
    if (!(await fs.stat(inputPath).catch(() => null))?.isFile()) {
      const signal = AbortSignal.timeout(60000);
      const stored = await openClip(userId, raw.fileName, { signal });
      if (stored) {
        try {
          temporary = await fs.mkdtemp(path.join(os.tmpdir(), "creator-caption-"));
          inputPath = path.join(temporary, raw.fileName);
          await pipeline(stored.data, createWriteStream(inputPath), { signal });
        } finally {
          stored.data.destroy();
        }
      } else if (allowedCaptionSource(raw.storageUrl)) {
        inputPath = await restoreCaptionSource(raw.storageUrl);
      } else {
        throw new Error("The original clip is unavailable. Regenerate it before adding captions.");
      }
    }
    const segments = clip.captions?.some(segment => segment.text?.trim())
      ? clip.captions
      : await getLocalSmartTranscript(inputPath, Date.now() + 180000);
    const style = { ...preset.style, animationStyle: preset.style.wordAnimation };
    // Preset sizes are defined for a phone preview. ASS uses a 1080-wide canvas.
    for (const field of ["fontSize", "strokeWidth", "letterSpacing", "shadowBlur", "shadowOffsetX", "shadowOffsetY"]) {
      style[field] = (Number(style[field]) || 0) * 3.6;
    }
    const rows = groupCaptionWords(segments, parseInt(style.wordsInRow, 10) || 3);
    if (!rows.length) throw new Error("No speech transcript was available. The clip was held from automatic posting.");
    // Preserve the transcript even when the render or upload has to be retried.
    clip.captions = segments;
    output = await burnSubtitles({ inputPath, segments: rows, style, creatorExport: true });
    await uploadClip(userId, output.outputPath);
    return {
      ...clip,
      captions: segments,
      captionSource: raw,
      captionPreset: preset.id,
      captionedFileName: output.fileName,
      captionError: null,
      downloadUrl: `/api/files/download/${output.fileName}`,
      previewUrl: `/api/files/download/${output.fileName}`,
    };
  } finally {
    if (temporary) await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
    if (output) await fs.rm(output.outputPath, { force: true }).catch(() => {});
  }
}

module.exports = { captionCreatorClip, selectPreset };
