const prisma = require('../lib/prisma');
const { lockCustomer } = require('../middleware/customerAuth');
const { addPublishJob } = require('../queue/publishQueue');
const { recordActivity } = require('./creatorActivityService');
const { getPresetById } = require('../../public/captionPresets');
const { isCaptionedClipName } = require('./storage/supabaseClipStorage');

const SUPPORTED = ['YOUTUBE', 'INSTAGRAM'];
const PENDING = ['DRAFT', 'QUEUED', 'RETRYING', 'FAILED'];
const invalid = message => Object.assign(new Error(message), { status: 400 });
const setupError = message => Object.assign(new Error(message), { code: 'CREATOR_POST_SETUP' });
const quarterHourMs = 15 * 60000;

function creatorClipPreferences(input, defaults = {}) {
  const captionPreset = input.captionPreset ?? defaults.captionPreset ?? 'random';
  if (captionPreset !== 'random' && !getPresetById(captionPreset)) throw invalid('Choose a valid caption preset.');
  const autoFacecam = input.autoFacecam ?? defaults.autoFacecam ?? false;
  if (typeof autoFacecam !== 'boolean') throw invalid('Choose whether to auto-detect facecams.');
  return { captionPreset, autoFacecam };
}

function postingWindow(input) {
  if (!input) return null;
  if (typeof input.start !== 'string' || !/^([01]\d|2[0-3]):(00|15|30|45)$/.test(input.start)
    || typeof input.timeZone !== 'string' || input.timeZone.length > 80) {
    throw invalid('Choose a posting start time in 15-minute increments and a time zone.');
  }
  try { new Intl.DateTimeFormat('en-GB', { timeZone: input.timeZone }); }
  catch { throw invalid('Choose a valid posting time zone.'); }
  return { start: input.start, timeZone: input.timeZone };
}

function nextPostingTime(earliest, window) {
  if (!window) return new Date(earliest);
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: window.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const toMinutes = value => {
    const [hour, minute] = value.split(':').map(Number);
    return hour * 60 + minute;
  };
  const start = toMinutes(window.start);
  for (let slot = Math.ceil(earliest / quarterHourMs) * quarterHourMs; slot <= earliest + 48 * 3600000; slot += quarterHourMs) {
    const offset = (toMinutes(clock.format(slot)) - start + 1440) % 1440;
    if (offset < 180) return new Date(slot);
  }
  throw setupError('ClipFlow could not find a slot in the preferred posting window.');
}

async function saveAutoPostSettings(userId, channelId, input) {
  if (typeof input?.enabled !== 'boolean') throw invalid('Choose whether automatic posting is enabled.');
  return prisma.$transaction(async tx => {
    const owner = await lockCustomer(tx, userId);
    if (owner.deletionRequestedAt) throw invalid('Account deletion is in progress.');
    const channel = await tx.creatorChannel.findFirst({ where: { id: channelId, userId, deletedAt: null } });
    if (!channel) throw Object.assign(new Error('Creator not found.'), { status: 404 });
    const preferences = creatorClipPreferences(input, channel.autoPostSettings || {});
    const window = input.postingWindow === undefined ? channel.autoPostSettings?.postingWindow ?? null : postingWindow(input.postingWindow);
    if (!input.enabled) {
      await tx.scheduledPost.updateMany({ where: { creatorChannelId: channelId, status: { in: PENDING } }, data: { status: 'CANCELLED' } });
      return tx.creatorChannel.update({ where: { id: channelId }, data: { autoPostEnabled: false, autoPostError: null,
        autoPostSettings: { ...(channel.autoPostSettings || {}), ...preferences, postingWindow: window } } });
    }
    const accountIds = input.accountIds;
    if (!Array.isArray(accountIds) || !accountIds.length || accountIds.length > 10 || accountIds.some(id => typeof id !== 'string') || new Set(accountIds).size !== accountIds.length) {
      throw invalid('Select between one and ten connected accounts.');
    }
    if (!['private', 'unlisted', 'public'].includes(input.visibility)) throw invalid('Choose a valid YouTube visibility.');
    if (!Number.isInteger(input.intervalMinutes) || input.intervalMinutes < 15 || input.intervalMinutes > 1440) throw invalid('Posting interval must be between 15 and 1440 minutes.');
    const accounts = await tx.socialAccount.findMany({ where: { id: { in: accountIds }, userId, platform: { in: SUPPORTED } }, select: { id: true } });
    if (accounts.length !== accountIds.length) throw invalid('Select your own connected YouTube or Instagram accounts.');
    // New settings apply only to future generation jobs; existing queued posts are cancelled.
    await tx.scheduledPost.updateMany({ where: { creatorChannelId: channelId, status: { in: PENDING } }, data: { status: 'CANCELLED' } });
    return tx.creatorChannel.update({ where: { id: channelId }, data: { autoPostEnabled: true, autoPostError: null,
      autoPostSettings: { accountIds, visibility: input.visibility, intervalMinutes: input.intervalMinutes, ...preferences, postingWindow: window, enabledAt: new Date().toISOString() } } });
  }, { maxWait: 10000, timeout: 20000 });
}

async function queueCreatorAutoPosts(generationJobId) {
  const job = await prisma.generationJob.findUnique({ where: { id: generationJobId } });
  const metadata = job?.requestJson?.metadata;
  if (!job?.userId || job.status !== 'COMPLETED' || !(metadata?.creatorVideoId || metadata?.creatorLiveCaptureId) || !metadata.creatorChannelId) return;
  await prisma.$transaction(async tx => {
    const owner = await lockCustomer(tx, job.userId);
    if (owner.deletionRequestedAt) return;
    const current = await tx.generationJob.findUnique({ where: { id: job.id } });
    if (current?.autoPostProcessedAt) return;
    const channel = await tx.creatorChannel.findFirst({ where: { id: metadata.creatorChannelId, userId: job.userId, active: true, deletedAt: null, autoPostEnabled: true } });
    const settings = channel?.autoPostSettings;
    if (!settings || !(new Date(settings.enabledAt) <= new Date(job.createdAt))) return;
    const accounts = await tx.socialAccount.findMany({ where: { userId: job.userId, id: { in: settings.accountIds || [] }, platform: { in: SUPPORTED } }, select: { id: true, platform: true } });
    if (accounts.length !== settings.accountIds.length) throw setupError('A selected social account was disconnected. Update automatic posting settings.');
    const clips = current.resultJson?.clips || [];
    const captionedBatch = Boolean(current.resultJson?.creatorCaptionPreset || metadata.creatorCaptionPreset);
    for (let index = 0; index < clips.length; index++) {
      const result = clips[index];
      const storedName = isCaptionedClipName(result.captionedFileName) ? result.captionedFileName : null;
      if (!storedName && captionedBatch) continue;
      const storageUrl = storedName ? null : result.storageUrl;
      if (!storedName && !/^https:\/\/res\.cloudinary\.com\//.test(storageUrl || '')) {
        throw setupError('Clip hosting is unavailable for an older upload. Apply a caption preset to that upload to store a publishable clip.');
      }
      const title = String(result.title || result.hook || metadata.title || channel.channelTitle).replace(/\s+/g, ' ').trim().slice(0, 100);
      const clipId = `creator-${job.id}-${index}${storedName ? '-' + storedName : ''}`;
      await tx.clip.upsert({ where: { id: clipId }, update: {}, create: { id: clipId, userId: job.userId, title,
        fileName: storedName, localPath: storedName ? null : result.filePath || result.outputPath || null,
        storageUrl, mimeType: 'video/mp4', aspectRatio: '9:16', durationSeconds: Number(result.duration) || null } });
      for (const account of accounts) {
        const automationKey = `${job.id}:${index}:${account.id}`;
        const existing = await tx.scheduledPost.findUnique({ where: { automationKey } });
        if (existing) {
          if (storedName && existing.clipId !== clipId && existing.status === 'QUEUED') {
            await tx.scheduledPost.updateMany({
              where: { id: existing.id, status: 'QUEUED', platformContainerId: null, platformPostId: null },
              data: { clipId },
            });
          }
          continue;
        }
        const previous = await tx.scheduledPost.findFirst({ where: { userId: job.userId, socialAccountId: account.id, status: { in: ['QUEUED', 'PROCESSING', 'RETRYING', 'PUBLISHED'] } }, orderBy: { scheduledFor: 'desc' } });
        const earliest = Math.max(Date.now() + 30000, previous ? +new Date(previous.scheduledFor) + settings.intervalMinutes * 60000 : 0);
        const scheduledFor = nextPostingTime(earliest, settings.postingWindow);
        await tx.scheduledPost.create({ data: { userId: job.userId, socialAccountId: account.id, clipId, creatorChannelId: channel.id, automationKey,
          platform: account.platform, title, caption: `${title}\nSource: ${job.sourceUrl || ''}`.trim(), hashtags: account.platform === 'YOUTUBE' ? '#Shorts' : '#Reels',
          visibility: settings.visibility, scheduledFor, status: 'QUEUED' } });
      }
    }
    await tx.generationJob.update({ where: { id: job.id }, data: { autoPostProcessedAt: new Date() } });
  }, { maxWait: 10000, timeout: 20000 });
  await deliverAutoPosts(metadata.creatorChannelId);
}

async function deliverAutoPosts(channelId) {
  let cursor;
  do {
    const posts = await prisma.scheduledPost.findMany({ where: { creatorChannelId: channelId, status: 'QUEUED' },
      orderBy: { id: 'asc' }, take: 100, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
    if (!posts.length) return;
    for (const post of posts) {
      await addPublishJob({ scheduledPostId: post.id, runAt: post.scheduledFor });
      await recordActivity(channelId, `${post.id}:queued`, 'Queued', `${post.platform} post scheduled`).catch(() => {});
    }
    cursor = posts.at(-1).id;
  } while (cursor);
}

async function reconcileAutoPosts(channel) {
  if (!channel.autoPostEnabled || !channel.active || channel.deletedAt) return;
  try {
    // Do not blindly repeat an upload whose result was lost during a worker restart.
    await prisma.scheduledPost.updateMany({ where: { creatorChannelId: channel.id, status: 'PROCESSING', updatedAt: { lt: new Date(Date.now() - 45 * 60000) } },
      data: { status: 'FAILED', errorMessage: 'Publishing was interrupted. Check the destination account before retrying to avoid a duplicate post.' } });
    let cursor;
    let setupMessage = null;
    do {
      const jobs = await prisma.generationJob.findMany({ where: { userId: channel.userId, status: 'COMPLETED', autoPostProcessedAt: null,
        createdAt: { gte: new Date(channel.autoPostSettings.enabledAt) }, requestJson: { path: ['metadata', 'creatorChannelId'], equals: channel.id } },
        orderBy: { id: 'asc' }, take: 25, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
      if (!jobs.length) break;
      for (const job of jobs) {
        try { await queueCreatorAutoPosts(job.id); }
        catch (error) {
          if (error.code !== 'CREATOR_POST_SETUP') throw error;
          setupMessage = error.message;
        }
      }
      cursor = jobs.at(-1).id;
    } while (cursor);
    await deliverAutoPosts(channel.id);
    await prisma.creatorChannel.update({ where: { id: channel.id }, data: { autoPostError: setupMessage } });
  } catch (error) {
    console.warn('[AutoPost] Recovery needs attention:', error.code || 'AUTO_POST_FAILED');
    await prisma.creatorChannel.update({ where: { id: channel.id }, data: { autoPostError: 'Automatic posting could not queue all clips. Check connected accounts and clip hosting, then refresh. Recovery retries automatically.' } });
  }
}

module.exports = { creatorClipPreferences, saveAutoPostSettings, queueCreatorAutoPosts, reconcileAutoPosts, nextPostingTime };
