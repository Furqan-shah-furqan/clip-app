const prisma = require('../lib/prisma');
const { lockCustomer } = require('../middleware/customerAuth');
const { addPublishJob } = require('../queue/publishQueue');
const { recordActivity } = require('./creatorActivityService');

const SUPPORTED = ['YOUTUBE', 'INSTAGRAM'];
const PENDING = ['DRAFT', 'QUEUED', 'RETRYING', 'FAILED'];
const invalid = message => Object.assign(new Error(message), { status: 400 });

async function saveAutoPostSettings(userId, channelId, input) {
  if (typeof input?.enabled !== 'boolean') throw invalid('Choose whether automatic posting is enabled.');
  return prisma.$transaction(async tx => {
    const owner = await lockCustomer(tx, userId);
    if (owner.deletionRequestedAt) throw invalid('Account deletion is in progress.');
    const channel = await tx.creatorChannel.findFirst({ where: { id: channelId, userId, deletedAt: null } });
    if (!channel) throw Object.assign(new Error('Creator not found.'), { status: 404 });
    if (!input.enabled) {
      await tx.scheduledPost.updateMany({ where: { creatorChannelId: channelId, status: { in: PENDING } }, data: { status: 'CANCELLED' } });
      return tx.creatorChannel.update({ where: { id: channelId }, data: { autoPostEnabled: false, autoPostError: null } });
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
      autoPostSettings: { accountIds, visibility: input.visibility, intervalMinutes: input.intervalMinutes, enabledAt: new Date().toISOString() } } });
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
    if (accounts.length !== settings.accountIds.length) throw Error('A selected social account was disconnected. Update automatic posting settings.');
    const clips = current.resultJson?.clips || [];
    for (let index = 0; index < clips.length; index++) {
      const result = clips[index];
      const storageUrl = result.storageUrl;
      // Delayed posts must survive Render's ephemeral filesystem.
      if (!storageUrl || !/^https:\/\/res\.cloudinary\.com\//.test(storageUrl)) throw Error('Clip hosting is unavailable. Automatic posting will retry after the clip has durable storage.');
      const title = String(result.title || result.hook || metadata.title || channel.channelTitle).replace(/\s+/g, ' ').trim().slice(0, 100);
      const clipId = `creator-${job.id}-${index}`;
      await tx.clip.upsert({ where: { id: clipId }, update: {}, create: { id: clipId, userId: job.userId, title,
        localPath: result.filePath || result.outputPath || null, storageUrl, mimeType: 'video/mp4', aspectRatio: '9:16', durationSeconds: Number(result.duration) || null } });
      for (const account of accounts) {
        const automationKey = `${job.id}:${index}:${account.id}`;
        if (await tx.scheduledPost.findUnique({ where: { automationKey } })) continue;
        const previous = await tx.scheduledPost.findFirst({ where: { userId: job.userId, socialAccountId: account.id, status: { in: ['QUEUED', 'PROCESSING', 'RETRYING', 'PUBLISHED'] } }, orderBy: { scheduledFor: 'desc' } });
        const scheduledFor = new Date(Math.max(Date.now() + 30000, previous ? +new Date(previous.scheduledFor) + settings.intervalMinutes * 60000 : 0));
        await tx.scheduledPost.create({ data: { userId: job.userId, socialAccountId: account.id, clipId, creatorChannelId: channel.id, automationKey,
          platform: account.platform, title, caption: `${title}\nSource: ${job.sourceUrl || ''}`.trim(), hashtags: account.platform === 'YOUTUBE' ? '#Shorts' : '#Reels',
          visibility: settings.visibility, scheduledFor, status: 'QUEUED' } });
      }
    }
    await tx.generationJob.update({ where: { id: job.id }, data: { autoPostProcessedAt: new Date() } });
    await tx.creatorChannel.update({ where: { id: channel.id }, data: { autoPostError: null } });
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
    do {
      const jobs = await prisma.generationJob.findMany({ where: { userId: channel.userId, status: 'COMPLETED', autoPostProcessedAt: null,
        createdAt: { gte: new Date(channel.autoPostSettings.enabledAt) }, requestJson: { path: ['metadata', 'creatorChannelId'], equals: channel.id } },
        orderBy: { id: 'asc' }, take: 25, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
      if (!jobs.length) break;
      for (const job of jobs) await queueCreatorAutoPosts(job.id);
      cursor = jobs.at(-1).id;
    } while (cursor);
    await deliverAutoPosts(channel.id);
    await prisma.creatorChannel.update({ where: { id: channel.id }, data: { autoPostError: null } });
  } catch (error) {
    console.warn('[AutoPost] Recovery needs attention:', error.code || 'AUTO_POST_FAILED');
    await prisma.creatorChannel.update({ where: { id: channel.id }, data: { autoPostError: 'Automatic posting could not queue all clips. Check connected accounts and clip hosting, then refresh. Recovery retries automatically.' } });
  }
}

module.exports = { saveAutoPostSettings, queueCreatorAutoPosts, reconcileAutoPosts };
