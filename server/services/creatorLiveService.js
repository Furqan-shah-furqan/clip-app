const prisma = require("../lib/prisma");
const customerAuth = require("../middleware/customerAuth");
const { addGenerationJob } = require("../queue/generationQueue");
const { findChannelLive } = require("./liveCaptureService");
const { recordActivity } = require('./creatorActivityService');

const INTERVAL_MS = 5 * 60 * 1000;
const CAPTURE_RETRY_DELAY_MS = 30 * 60 * 1000;
const TERMINAL = ["COMPLETED", "FAILED", "CANCELLED", "AWAITING_UPLOAD"];
const LIVE_BLOCKED_STAGE = "Live capture blocked";
const isBlockedLiveJob = job => job?.status === "FAILED" && (
  [LIVE_BLOCKED_STAGE, "Source restricted"].includes(job.stage) ||
  /\(LIVE_(?:AUTH_REQUIRED|ACCESS_BLOCKED|SOURCE_RESTRICTED)\)/.test(job.errorMessage || "")
);

async function deliverCapture(capture) {
  if (!capture.generationJobId) return;
  const job = await prisma.generationJob.findUnique({ where: { id: capture.generationJobId } });
  if (!job || job.status !== "QUEUED") return;
  try {
    await addGenerationJob(job.id);
    await prisma.creatorLiveCapture.update({ where: { id: capture.id }, data: { status: "QUEUED", errorMessage: null } });
  } catch {
    await prisma.creatorLiveCapture.update({ where: { id: capture.id }, data: {
      status: "QUEUEING", errorMessage: "Waiting for the generation queue. Delivery will retry automatically.",
    } });
  }
}

async function queueLiveCapture(channel, video, now = new Date()) {
  const capture = await prisma.$transaction(async tx => {
    const user = await customerAuth.lockCustomer(tx, channel.userId);
    if (user.deletionRequestedAt) return null;
    const current = await tx.creatorChannel.findUnique({ where: { id: channel.id } });
    if (!current?.active || current.deletedAt || !current.liveClippingEnabled) return null;
    const pending = await tx.creatorLiveCapture.findMany({ where: { creatorChannelId: channel.id }, orderBy: { createdAt: "desc" }, take: 1 });
    if (pending[0]?.generationJobId) {
      const job = await tx.generationJob.findUnique({ where: { id: pending[0].generationJobId } });
      if (job && !TERMINAL.includes(job.status)) return null;
      if (pending[0].videoId === video.id && job?.status === "FAILED") {
        if (isBlockedLiveJob(job)) return null;
        const failedAt = new Date(job.completedAt || pending[0].windowStart);
        if (now - failedAt < CAPTURE_RETRY_DELAY_MS) return null;
      }
    }
    const windowStart = new Date(Math.floor(now.getTime() / INTERVAL_MS) * INTERVAL_MS);
    const where = { creatorChannelId_videoId_windowStart: { creatorChannelId: channel.id, videoId: video.id, windowStart } };
    if (await tx.creatorLiveCapture.findUnique({ where })) return null;
    const created = await tx.creatorLiveCapture.create({ data: {
      creatorChannelId: channel.id, videoId: video.id, title: String(video.title || "Live stream").slice(0, 240), windowStart,
    } });
    const job = await tx.generationJob.create({ data: {
      userId: channel.userId, sourceType: "youtube", sourceUrl: `https://www.youtube.com/watch?v=${video.id}`,
      status: "QUEUED", stage: "Live section queued for recording...",
      requestJson: { sourceType: "youtube", sourceUrl: `https://www.youtube.com/watch?v=${video.id}`,
        maxClips: 3, aspectRatio: "9:16", clipLengthSec: 30, minDurationSec: 15, maxDurationSec: 60,
        metadata: { title: created.title, creatorChannelId: channel.id, creatorLiveCaptureId: created.id,
          creatorCaptionPreset: current.autoPostSettings?.captionPreset || "random",
          creatorAutoFacecam: current.autoPostSettings?.autoFacecam === true,
          liveVideoId: video.id, liveChannelId: channel.channelId } },
    } });
    return tx.creatorLiveCapture.update({ where: { id: created.id }, data: { generationJobId: job.id } });
  }, { maxWait: 10000, timeout: 20000 });
  if (capture) await recordActivity(channel.id, `${channel.id}:live:${video.id}`, 'Live detected', `Live detected: ${String(video.title || 'Creator live stream').slice(0, 240)}`).catch(() => {});
  if (capture) await deliverCapture(capture);
  return capture;
}


async function handleLiveVideo(channel, video) {
  if (!channel.liveClippingEnabled || !channel.active || channel.deletedAt) return false;
  const details = video.liveStreamingDetails;
  if (!details && !["live", "upcoming"].includes(video.snippet?.liveBroadcastContent)) return false;
  const status = details?.actualEndTime ? "ENDED"
    : (details?.actualStartTime || video.snippet?.liveBroadcastContent === "live") ? "LIVE" : "UPCOMING";
  await prisma.creatorChannel.updateMany({ where: {
    id: channel.id,
    ...(status === "LIVE" ? {} : { OR: [{ liveStatus: { not: "LIVE" } }, { liveVideoId: video.id }] }),
  }, data: {
    liveStatus: status, liveVideoId: video.id, liveTitle: String(video.snippet?.title || "Live stream").slice(0, 240),
    lastLiveCheckAt: new Date(), liveError: null,
  } });
  if (status === "LIVE") await queueLiveCapture(channel, { id: video.id, title: video.snippet?.title });
  if (status !== "ENDED") return true;
  const captures = await prisma.creatorLiveCapture.findMany({ where: { creatorChannelId: channel.id, videoId: video.id }, select: { generationJobId: true } });
  const jobIds = captures.map(capture => capture.generationJobId).filter(Boolean);
  if (!jobIds.length) return false;
  const usableCapture = await prisma.generationJob.findFirst({
    where: { id: { in: jobIds }, userId: channel.userId, status: { notIn: ["FAILED", "CANCELLED", "AWAITING_UPLOAD"] } },
    select: { id: true },
  });
  return Boolean(usableCapture);
}

async function checkLiveChannel(channel) {
  if (!channel.liveClippingEnabled || !channel.active || channel.deletedAt) return;
  const pending = await prisma.creatorLiveCapture.findMany({ where: { creatorChannelId: channel.id, status: "QUEUEING" } });
  for (const capture of pending) await deliverCapture(capture);
  // A recording already verifies this stream; avoid a second heavy extractor on the free instance.
  const latest = await prisma.creatorLiveCapture.findMany({ where: { creatorChannelId: channel.id }, orderBy: { createdAt: "desc" }, take: 1 });
  if (latest[0]?.generationJobId) {
    const job = await prisma.generationJob.findUnique({ where: { id: latest[0].generationJobId } });
    if (job && !TERMINAL.includes(job.status)) return;
  }
  try {
    const info = await findChannelLive(channel.channelId);
    if (!info) {
      await prisma.creatorChannel.update({ where: { id: channel.id }, data: { liveStatus: "OFFLINE", liveVideoId: null, liveTitle: null, liveError: null, lastLiveCheckAt: new Date() } });
      return;
    }
    if (!/^[\w-]{11}$/.test(info.id || "")) throw new Error("Invalid live video ID.");
    await handleLiveVideo(channel, { id: info.id, snippet: { title: info.title, liveBroadcastContent: info.is_live ? "live" : "upcoming" } });
  } catch (error) {
    console.warn(`[CreatorMonitor] Live check failed for ${channel.id}:`, error.code || "LIVE_CHECK_FAILED", error.liveLookupError ? error.diagnostic : "");
    const message = error.liveLookupError ? error.message : "Live monitoring could not check or queue this stream. ClipFlow will retry automatically.";
    await prisma.creatorChannel.update({ where: { id: channel.id }, data: {
      liveStatus: "ERROR", lastLiveCheckAt: new Date(), liveError: message,
    } });
    await recordActivity(channel.id, `${channel.id}:live-check-failed`, 'Failed', `${message} Check source access, then choose Check live now.`).catch(() => {});
  }
}

async function liveJobAllowed(job) {
  const metadata = job.requestJson?.metadata;
  if (!metadata?.creatorLiveCaptureId) return true;
  const channel = await prisma.creatorChannel.findUnique({ where: { id: metadata.creatorChannelId } });
  return Boolean(channel?.userId === job.userId && channel.active && !channel.deletedAt && channel.liveClippingEnabled);
}

module.exports = { handleLiveVideo, checkLiveChannel, queueLiveCapture, liveJobAllowed, isBlockedLiveJob, LIVE_BLOCKED_STAGE };
