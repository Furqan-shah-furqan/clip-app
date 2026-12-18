const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { Readable } = require('node:stream');

function load(file, deps) {
  const filename = path.resolve(__dirname, '../server', file);
  const real = createRequire(filename);
  const context = { require: name => deps[name] || (name.includes('creatorActivityService') ? { recordActivity: async () => {} } : real(name)), module: { exports: {} }, __dirname: path.dirname(filename),
    process: { env: { CUSTOMER_AUTH_ENABLED: 'true' } }, console: { log() {}, warn() {}, error() {} }, URL, AbortSignal, Buffer, setTimeout, clearTimeout };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context);
  return context.module.exports;
}

function harness() {
  const channel = { id: 'creator', userId: 'owner', active: true, autoPostEnabled: true, channelTitle: 'Creator',
    autoPostSettings: { accountIds: ['youtube', 'instagram'], visibility: 'private', intervalMinutes: 60, enabledAt: new Date(Date.now() - 10000).toISOString() } };
  const accounts = [{ id: 'youtube', userId: 'owner', platform: 'YOUTUBE' }, { id: 'instagram', userId: 'owner', platform: 'INSTAGRAM' }, { id: 'foreign', userId: 'other', platform: 'YOUTUBE' }];
  const job = { id: 'generation', userId: 'owner', status: 'COMPLETED', createdAt: new Date(), sourceUrl: 'https://www.youtube.com/watch?v=liveVideo01',
    requestJson: { metadata: { creatorChannelId: channel.id, creatorVideoId: 'video' } }, resultJson: { clips: [{ title: 'First moment', storageUrl: 'https://res.cloudinary.com/test/video/upload/clip.mp4', duration: 30 }] } };
  const posts = [], clips = new Map(), delivered = new Set();
  let queueOffline = false, lock = Promise.resolve();
  const matches = (post, where) => (!where.creatorChannelId || post.creatorChannelId === where.creatorChannelId)
    && (!where.status || (typeof where.status === 'string' ? post.status === where.status : where.status.in.includes(post.status)))
    && (!where.id || post.id === where.id)
    && (where.platformContainerId !== null || !post.platformContainerId)
    && (where.platformPostId !== null || !post.platformPostId);
  const db = {
    $transaction: async fn => { const previous = lock; let unlock; lock = new Promise(resolve => unlock = resolve); await previous; try { return await fn(db); } finally { unlock(); } },
    creatorChannel: {
      findFirst: async ({ where }) => where.id === channel.id && where.userId === channel.userId && (!where.autoPostEnabled || channel.autoPostEnabled) && (!where.active || channel.active) && !channel.deletedAt ? channel : null,
      update: async ({ data }) => Object.assign(channel, data),
    },
    socialAccount: { findMany: async ({ where }) => accounts.filter(a => a.userId === where.userId && where.id.in.includes(a.id) && where.platform.in.includes(a.platform)) },
    generationJob: { findUnique: async () => job, update: async ({ data }) => Object.assign(job, data), findMany: async () => job.autoPostProcessedAt ? [] : [job] },
    clip: { upsert: async ({ where, create }) => { if (!clips.has(where.id)) clips.set(where.id, create); return clips.get(where.id); } },
    scheduledPost: {
      findUnique: async ({ where }) => posts.find(p => p.automationKey === where.automationKey),
      findFirst: async ({ where }) => posts.filter(p => p.socialAccountId === where.socialAccountId && matches(p, where)).sort((a, b) => b.scheduledFor - a.scheduledFor)[0],
      create: async ({ data }) => { const post = { id: 'post-' + posts.length, ...data }; posts.push(post); return post; },
      updateMany: async ({ where, data }) => { posts.filter(p => matches(p, where)).forEach(p => Object.assign(p, data)); return { count: posts.length }; },
      findMany: async ({ where, cursor }) => cursor ? [] : posts.filter(p => matches(p, where)),
    },
  };
  const api = load('services/creatorAutoPostService.js', { '../lib/prisma': db,
    '../middleware/customerAuth': { lockCustomer: async () => ({}) },
    '../queue/publishQueue': { addPublishJob: async post => { if (queueOffline) throw Error('queue unavailable'); delivered.add(post.scheduledPostId); } } });
  return { api, db, channel, accounts, job, posts, clips, delivered, offline: value => { queueOffline = value; } };
}

test('completed creator uploads schedule each clip once for each owned destination', async () => {
  const h = harness();
  await Promise.all([h.api.queueCreatorAutoPosts(h.job.id), h.api.queueCreatorAutoPosts(h.job.id)]);
  assert.equal(h.clips.size, 1); assert.equal(h.posts.length, 2); assert.equal(h.delivered.size, 2);
  assert.ok(h.posts.every(p => p.userId === 'owner' && p.visibility === 'private'));
  h.job.id = 'next-generation'; h.job.autoPostProcessedAt = null;
  h.job.requestJson.metadata.creatorLiveCaptureId = 'live'; delete h.job.requestJson.metadata.creatorVideoId;
  await h.api.queueCreatorAutoPosts(h.job.id);
  assert.equal(h.posts.length, 4);
  assert.ok(h.posts[2].scheduledFor - h.posts[0].scheduledFor >= 60 * 60000);
});

test('Redis delivery recovers existing posts without duplicating clips or posts', async () => {
  const h = harness(); h.offline(true);
  await assert.rejects(h.api.queueCreatorAutoPosts(h.job.id), /queue unavailable/);
  assert.equal(h.posts.length, 2); assert.ok(h.job.autoPostProcessedAt);
  h.offline(false); await h.api.reconcileAutoPosts(h.channel);
  assert.equal(h.delivered.size, 2); assert.equal(h.posts.length, 2); assert.equal(h.channel.autoPostError, null);
});

test('captioned owner clips schedule both destinations and restyling only changes still-queued posts', async () => {
  const h = harness();
  h.job.resultJson = {
    creatorCaptionPreset: 'random',
    clips: [
      { title: 'First moment', captionedFileName: 'captioned_first.mp4', filePath: 'raw-first.mp4', duration: 30 },
      { title: 'Second moment', fileName: 'smart_clip_second.mp4', captionError: 'No speech' },
    ],
  };
  await h.api.queueCreatorAutoPosts(h.job.id);
  assert.equal(h.posts.length, 2);
  const original = h.posts[0].clipId;
  assert.equal(h.clips.get(original).fileName, 'captioned_first.mp4');
  assert.equal(h.clips.get(original).localPath, null);
  assert.equal(h.clips.get(original).storageUrl, null);
  h.posts[0].status = 'PROCESSING';
  h.job.resultJson.clips[0].captionedFileName = 'captioned_restyled.mp4';
  h.job.autoPostProcessedAt = null;
  await h.api.queueCreatorAutoPosts(h.job.id);
  assert.equal(h.posts.length, 2);
  assert.equal(h.posts[0].clipId, original);
  assert.equal(h.clips.get(h.posts[1].clipId).fileName, 'captioned_restyled.mp4');
});

test('posting window rounds to the next valid local slot and can cross midnight', () => {
  const { nextPostingTime } = harness().api;
  const evening = { start: '18:00', timeZone: 'Asia/Karachi' };
  assert.equal(nextPostingTime(Date.parse('2026-12-17T11:01:00Z'), evening).toISOString(), '2026-12-17T13:00:00.000Z');
  assert.equal(nextPostingTime(Date.parse('2026-12-17T15:54:00Z'), evening).toISOString(), '2026-12-18T13:00:00.000Z');
  const late = { ...evening, start: '23:00' };
  assert.equal(nextPostingTime(Date.parse('2026-12-17T19:02:00Z'), late).toISOString(), '2026-12-17T19:15:00.000Z');
});

test('automatic posting rejects other customers accounts, unsupported visibility and unsafe intervals', async () => {
  const h = harness();
  const input = { enabled: true, accountIds: ['youtube'], visibility: 'private', intervalMinutes: 60 };
  for (const change of [{ accountIds: ['foreign'] }, { accountIds: [] }, { accountIds: ['youtube', 'youtube'] }, { visibility: 'secret' }, { intervalMinutes: 14 }, { intervalMinutes: 1.5 }]) {
    await assert.rejects(h.api.saveAutoPostSettings('owner', 'creator', { ...input, ...change }), error => error.status === 400);
  }
  await assert.rejects(h.api.saveAutoPostSettings('other', 'creator', input), error => error.status === 404);
});

test('creator clip preferences validate and survive posting settings changes', async () => {
  const h = harness();
  const preferences = h.api.creatorClipPreferences({ captionPreset: 'ruby-script', autoFacecam: true });
  assert.equal(preferences.captionPreset, 'ruby-script');
  assert.equal(preferences.autoFacecam, true);
  assert.throws(() => h.api.creatorClipPreferences({ autoFacecam: 'true' }), /auto-detect facecams/);
  assert.throws(() => h.api.creatorClipPreferences({ captionPreset: 'unknown' }), /valid caption preset/);
  h.channel.autoPostSettings = preferences;
  await h.api.saveAutoPostSettings('owner', 'creator', { enabled: true, accountIds: ['youtube'], visibility: 'private', intervalMinutes: 60 });
  assert.equal(h.channel.autoPostSettings.captionPreset, 'ruby-script');
  assert.equal(h.channel.autoPostSettings.autoFacecam, true);
});

test('disabling automation cancels waiting posts and new settings do not backfill old jobs', async () => {
  const h = harness(); await h.api.queueCreatorAutoPosts(h.job.id);
  await h.api.saveAutoPostSettings('owner', 'creator', { enabled: false });
  assert.ok(h.posts.every(p => p.status === 'CANCELLED'));
  assert.equal(h.channel.autoPostEnabled, false);
  await h.api.saveAutoPostSettings('owner', 'creator', { enabled: true, accountIds: ['youtube'], visibility: 'public', intervalMinutes: 30 });
  h.job.autoPostProcessedAt = null; h.job.createdAt = new Date(0);
  await h.api.queueCreatorAutoPosts(h.job.id); assert.equal(h.posts.length, 2);
});

test('unowned, paused, unhosted and ordinary manual generations never auto-post', async () => {
  for (const mutation of [h => { h.channel.userId = 'other'; }, h => { h.channel.active = false; }, h => { h.channel.autoPostEnabled = false; }, h => { h.job.requestJson.metadata = {}; }]) {
    const h = harness(); mutation(h); await h.api.queueCreatorAutoPosts(h.job.id); assert.equal(h.posts.length, 0);
  }
  const h = harness(); h.job.resultJson.clips[0].storageUrl = null;
  await assert.rejects(h.api.queueCreatorAutoPosts(h.job.id), /hosting is unavailable/); assert.equal(h.posts.length, 0);
});

test('publisher cancels queued automation if the creator was disabled before execution', async () => {
  const schedule = { id: 'post', userId: 'owner', creatorChannelId: 'creator', automationKey: 'key', status: 'QUEUED',
    socialAccount: { userId: 'owner' }, clip: { userId: 'owner' } };
  let uploaded = false;
  const db = { scheduledPost: { updateMany: async () => ({ count: 1 }), findUnique: async () => schedule, update: async ({ data }) => Object.assign(schedule, data) },
    publishAttempt: { count: async () => 0 }, user: { findUnique: async () => ({}) }, creatorChannel: { findUnique: async () => ({ userId: 'owner', active: false }) } };
  const api = load('services/publishing/runScheduledPost.js', { '../../lib/prisma': db,
    './youtubePublisher': { publishYouTubePost: async () => { uploaded = true; } }, './instagramPublisher': {} });
  assert.equal((await api.runScheduledPostById('post')).reason, 'automation_disabled');
  assert.equal(uploaded, false); assert.equal(schedule.status, 'CANCELLED');
});

test('YouTube restores a hosted clip after the Render local file disappears and rejects other hosts', async () => {
  const api = load('services/publishing/youtubePublisher.js', { axios: { get: async () => ({ data: Readable.from(['fixture-video']) }) } });
  const result = await api.prepareVideoFile({ localPath: 'nonexistent-test.mp4', storageUrl: 'https://res.cloudinary.com/test/video/clip.mp4' });
  assert.equal(fs.readFileSync(result.videoPath, 'utf8'), 'fixture-video');
  const file = result.videoPath; result.cleanup(); assert.equal(fs.existsSync(file), false);
  await assert.rejects(api.prepareVideoFile({ storageUrl: 'https://127.0.0.1/private' }), /HTTPS Cloudinary/);
  await assert.rejects(api.prepareVideoFile({ storageUrl: 'https://res.cloudinary.com@127.0.0.1/private' }), /HTTPS Cloudinary/);
});

test('YouTube resumes an accepted upload without uploading another video', async () => {
  let uploads = 0;
  const api = load('services/publishing/youtubePublisher.js', {
    googleapis: { google: { youtube: () => ({ videos: { insert: async () => { uploads++; }, list: async () => ({ data: { items: [{ id: 'accepted001', status: { privacyStatus: 'private', uploadStatus: 'processed' } }] } }) } }) } },
    '../../utils/encrypt': { decryptText: () => 'fixture' },
    '../auth/youtubeAuthService': { createOAuthClient: () => ({ setCredentials() {} }) },
  });
  const result = await api.publishYouTubePost({ platformPostId: 'accepted001', visibility: 'private', clip: {},
    socialAccount: { platform: 'YOUTUBE', accessTokenEncrypted: 'fixture', tokenExpiresAt: new Date(Date.now() + 3600000) } });
  assert.equal(result.platformPostId, 'accepted001'); assert.equal(uploads, 0);
});

test('Instagram reuses its saved container and persists the accepted media ID', async () => {
  let containers = 0, published = 0, saved;
  const api = load('services/publishing/instagramPublisher.js', {
    axios: { get: async () => ({ data: { status_code: 'FINISHED' } }), post: async url => {
      if (url.endsWith('/media_publish')) { published++; return { data: { id: 'published-media' } }; }
      containers++; return { data: { id: 'new-container' } };
    } },
    '../../lib/prisma': { scheduledPost: { update: async ({ data }) => { saved = data; } } },
    '../../utils/encrypt': { decryptText: () => 'fixture' },
  });
  const result = await api.publishInstagramPost({ id: 'schedule', platformContainerId: 'existing-container',
    clip: { storageUrl: 'https://res.cloudinary.com/test/video/clip.mp4' }, socialAccount: { platform: 'INSTAGRAM', platformUserId: 'test-ig', accessTokenEncrypted: 'fixture' } });
  assert.equal(result.platformPostId, 'published-media'); assert.equal(containers, 0); assert.equal(published, 1);
  assert.equal(saved.platformPostId, 'published-media');
});

test('Instagram gets a temporary link for the owner and keeps it out of results and errors', async () => {
  const privateUrl = 'https://example.supabase.co/storage/v1/object/sign/clipflow-media/clips/owner/captioned_first.mp4?token=private-token';
  let rejectContainer = false;
  let signed = 0;
  const api = load('services/publishing/instagramPublisher.js', {
    '../storage/supabaseClipStorage': {
      isConfigured: () => true,
      isStoredClipName: name => name === 'captioned_first.mp4',
      signClip: async (owner, file) => {
        assert.equal(owner, 'owner');
        assert.equal(file, 'captioned_first.mp4');
        signed++;
        return privateUrl;
      },
    },
    axios: {
      get: async () => ({ data: { status_code: 'FINISHED', status: privateUrl } }),
      post: async (url, _body, { params }) => {
        if (url.endsWith('/media_publish')) return { data: { id: 'post' } };
        assert.equal(params.video_url, privateUrl);
        if (rejectContainer) throw Object.assign(new Error(privateUrl), { response: { data: { error: { message: privateUrl, code: 100 } } } });
        return { data: { id: 'container', unexpected: privateUrl } };
      },
    },
    '../../lib/prisma': { scheduledPost: { update: async () => {} } },
    '../../utils/encrypt': { decryptText: () => 'fixture' },
  });
  const post = { id: 'schedule', userId: 'owner', clip: { userId: 'owner', fileName: 'captioned_first.mp4' },
    socialAccount: { platform: 'INSTAGRAM', platformUserId: 'test-ig', accessTokenEncrypted: 'fixture' } };
  const result = await api.publishInstagramPost(post);
  assert.equal(result.platformPostId, 'post');
  assert.doesNotMatch(JSON.stringify(result), /private-token/);
  rejectContainer = true;
  await assert.rejects(api.publishInstagramPost(post), error => /code: 100/.test(error.message) && !JSON.stringify(error).includes('private-token'));
  await assert.rejects(api.publishInstagramPost({ ...post, userId: 'other' }), /local clip file path is missing/);
  assert.equal(signed, 2);
});

test('an interrupted automatic upload without a saved provider ID requires review instead of a second upload', async () => {
  const schedule = { id: 'post', status: 'PROCESSING', automationKey: 'key', updatedAt: new Date(Date.now() - 3600000) };
  const db = { scheduledPost: { updateMany: async () => ({ count: 0 }), findUnique: async () => schedule, update: async ({ data }) => Object.assign(schedule, data) } };
  const api = load('services/publishing/runScheduledPost.js', { '../../lib/prisma': db, './youtubePublisher': {}, './instagramPublisher': {} });
  const result = await api.runScheduledPostById('post', { skipIfAlreadyHandled: true });
  assert.equal(result.reason, 'interrupted_upload_needs_review'); assert.equal(schedule.status, 'FAILED');
});

test('YouTube can upload the owner’s private Supabase clip after the local copy is gone', async () => {
  const owner = 'owner';
  const fileName = 'smart_clip_fixture.mp4';
  const calls = [];
  let publishedId;
  const api = load('services/publishing/youtubePublisher.js', {
    '../storage/supabaseClipStorage': { openClip: async (userId, name) => {
      calls.push([userId, name]);
      return userId === owner && name === fileName ? { data: Readable.from(['private-video']) } : null;
    } },
    axios: { get: async () => { throw Error('Unexpected public storage request'); } },
    googleapis: { google: { youtube: () => ({ videos: {
      insert: async ({ requestBody, media }) => {
        assert.equal(requestBody.status.privacyStatus, 'unlisted');
        let content = '';
        for await (const chunk of media.body) content += chunk;
        assert.equal(content, 'private-video');
        return { data: { id: 'accepted001' } };
      },
      list: async () => ({ data: { items: [{ id: 'accepted001', status: { privacyStatus: 'unlisted', uploadStatus: 'processed' } }] } }),
    } }) } },
    '../../utils/encrypt': { decryptText: () => 'fixture' },
    '../auth/youtubeAuthService': { createOAuthClient: () => ({ setCredentials() {} }) },
    '../../lib/prisma': { scheduledPost: { update: async ({data}) => { publishedId = data.platformPostId; } } },
  });
  const clip = { userId: owner, fileName, localPath: 'absent-fixture.mp4' };
  const result = await api.publishYouTubePost({ id: 'post', clip, visibility: 'unlisted',
    socialAccount: { platform: 'YOUTUBE', accessTokenEncrypted: 'fixture', tokenExpiresAt: new Date(Date.now() + 3600000) } });
  assert.equal(result.platformPostId, 'accepted001');
  assert.equal(publishedId, 'accepted001');
  await assert.rejects(api.prepareVideoFile({ ...clip, userId: 'other' }), /Clip file is missing/);
  assert.deepEqual(calls, [[owner, fileName], ['other', fileName]]);
});
