const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

function load(name, deps, extra = {}) {
  const file = path.resolve(__dirname, '../server/services', name + '.js');
  const real = createRequire(file);
  const context = vm.createContext({ require: n => deps[n] || (n.includes('creatorActivityService') ? { recordActivity: async () => {} } : real(n)), module: { exports: {} },
    process: { env: {} }, console: { warn() {}, info() {} }, URL, setTimeout, clearTimeout, setInterval, clearInterval, ...extra });
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  return context;
}

function monitor() {
  const channel = { id: 'creator', userId: 'owner', channelId: 'UC' + 'a'.repeat(22), active: true, liveClippingEnabled: true };
  const captures = [], jobs = [], queued = [];
  let fail = false, discoveryError = false, deleted = false, lock = Promise.resolve();
  const db = {
    $transaction: async fn => { const previous = lock; let unlock; lock = new Promise(r => unlock = r); await previous; try { return await fn(db); } finally { unlock(); } },
    creatorChannel: {
      findUnique: async () => channel,
      update: async ({ data }) => Object.assign(channel, data),
      updateMany: async ({ where, data }) => {
        if (!where.OR || channel.liveStatus !== "LIVE" || channel.liveVideoId === where.OR[1].liveVideoId) Object.assign(channel, data);
      },
    },
    creatorLiveCapture: {
      findMany: async ({ where, take }) => captures.filter(c => c.creatorChannelId === where.creatorChannelId &&
        (!where.status || where.status === c.status) && (!where.videoId || where.videoId === c.videoId)).slice().reverse().slice(0, take),
      findFirst: async ({ where }) => captures.find(c => c.videoId === where.videoId),
      findUnique: async ({ where }) => { const key = where.creatorChannelId_videoId_windowStart; return captures.find(c => c.videoId === key.videoId && +c.windowStart === +key.windowStart); },
      create: async ({ data }) => { const capture = { id: 'capture-' + captures.length, status: 'QUEUEING', ...data }; captures.push(capture); return capture; },
      update: async ({ where, data }) => Object.assign(captures.find(c => c.id === where.id), data),
    },
    generationJob: {
      create: async ({ data }) => { const job = { id: 'job-' + jobs.length, ...data }; jobs.push(job); return job; },
      findUnique: async ({ where }) => jobs.find(j => j.id === where.id),
      findFirst: async ({ where }) => jobs.find(j => where.id.in.includes(j.id) && j.userId === where.userId && !where.status.notIn.includes(j.status)),
    },
  };
  const h = load('creatorLiveService', {
    '../lib/prisma': db,
    '../middleware/customerAuth': { lockCustomer: async () => ({ deletionRequestedAt: deleted }) },
    '../queue/generationQueue': { addGenerationJob: async id => { if (fail) throw Error('offline'); queued.push(id); } },
    './liveCaptureService': { findChannelLive: async () => { if (discoveryError) throw Error('provider secret must stay private'); return { id: 'liveVideo01', title: 'Creator live', is_live: true }; } },
  });
  return { api: h.module.exports, channel, captures, jobs, queued, setFail: v => fail = v, setError: v => discoveryError = v, setDeleted: v => deleted = v };
}

test('duplicate live checks queue one owned capture, then allow a later section only after completion', async () => {
  const m = monitor(), video = { id: 'liveVideo01', title: 'Live' }, now = new Date('2026-11-29T12:00:01Z');
  m.channel.autoPostSettings = { captionPreset: 'cyan-focus', autoFacecam: true };
  await Promise.all([m.api.queueLiveCapture(m.channel, video, now), m.api.queueLiveCapture(m.channel, video, now)]);
  assert.equal(m.jobs.length, 1); assert.equal(m.queued.length, 1); assert.equal(m.jobs[0].userId, 'owner');
  assert.equal(m.jobs[0].requestJson.metadata.creatorLiveCaptureId, m.captures[0].id);
  assert.equal(m.jobs[0].requestJson.metadata.creatorCaptionPreset, 'cyan-focus');
  assert.equal(m.jobs[0].requestJson.metadata.creatorAutoFacecam, true);
  await m.api.queueLiveCapture(m.channel, video, new Date(+now + 300000)); assert.equal(m.jobs.length, 1);
  m.jobs[0].status = 'COMPLETED';
  await m.api.queueLiveCapture(m.channel, video, now); assert.equal(m.jobs.length, 1);
  await m.api.queueLiveCapture(m.channel, video, new Date(+now + 300000)); assert.equal(m.jobs.length, 2);
});

test('a members-only stream does not keep requeuing and the next stream can run', async () => {
  const m = monitor();
  const video = { id: 'liveVideo01' };
  const start = new Date('2026-11-29T12:00:01Z');
  await m.api.queueLiveCapture(m.channel, video, start);
  Object.assign(m.jobs[0], { status: 'FAILED', stage: 'Source restricted' });
  await m.api.queueLiveCapture(m.channel, video, new Date(+start + 300000));
  assert.equal(m.jobs.length, 1);
  await m.api.queueLiveCapture(m.channel, { id: 'liveVideo02' }, new Date(+start + 300000));
  assert.equal(m.jobs.length, 2);
  const { lookupError } = require('../server/services/liveCaptureService');
  assert.equal(lookupError(new Error('Join this channel to get access to members-only content')).code, 'LIVE_SOURCE_RESTRICTED');
});

test('old auth failures and new blocked jobs stop repeated attempts and let the replay run', async () => {
  for (const saved of [
    { stage: 'Generation failed', errorMessage: 'Sign in to confirm (LIVE_AUTH_REQUIRED)' },
    { stage: 'Live capture blocked' },
  ]) {
    const m = monitor();
    const now = new Date('2026-11-29T12:00:01Z');
    const video = { id: 'liveVideo01', snippet: { title: 'Live', liveBroadcastContent: 'live' } };
    await m.api.queueLiveCapture(m.channel, video, now);
    Object.assign(m.jobs[0], { status: 'FAILED', ...saved });
    await m.api.queueLiveCapture(m.channel, video, new Date(+now + 300000));
    assert.equal(m.jobs.length, 1);
    const replay = { ...video, liveStreamingDetails: { actualEndTime: '2026-11-29T13:00:00Z' } };
    assert.equal(await m.api.handleLiveVideo(m.channel, replay), false);
    // A late update for the replay must not replace the new active broadcast.
    await m.api.handleLiveVideo(m.channel, { ...video, id: 'liveVideo02' });
    await m.api.handleLiveVideo(m.channel, replay);
    assert.equal(m.channel.liveVideoId, 'liveVideo02');
    assert.equal(m.channel.liveStatus, 'LIVE');
  }
});

test('a terminal transient failure stops creating captures for thirty minutes', async () => {
  const m = monitor();
  const video = { id: 'liveVideo01' };
  const now = new Date('2026-11-29T12:00:01Z');
  await m.api.queueLiveCapture(m.channel, video, now);
  Object.assign(m.jobs[0], { status: 'FAILED', completedAt: now });
  await m.api.queueLiveCapture(m.channel, video, new Date(+now + 300000));
  assert.equal(m.jobs.length, 1);
  await m.api.queueLiveCapture(m.channel, video, new Date(+now + 1800000));
  assert.equal(m.jobs.length, 2);
});

test('upcoming broadcasts wait, active broadcasts queue, and sampled archives do not download again', async () => {
  const m = monitor();
  const video = { id: 'liveVideo01', snippet: { title: 'Live', liveBroadcastContent: 'upcoming' }, liveStreamingDetails: { scheduledStartTime: '2026-11-29T12:00:00Z' } };
  assert.equal(await m.api.handleLiveVideo(m.channel, video), true); assert.equal(m.channel.liveStatus, 'UPCOMING'); assert.equal(m.jobs.length, 0);
  video.liveStreamingDetails.actualStartTime = '2026-11-29T12:00:00Z';
  await m.api.handleLiveVideo(m.channel, video); assert.equal(m.channel.liveStatus, 'LIVE'); assert.equal(m.jobs.length, 1);
  video.liveStreamingDetails.actualEndTime = '2026-11-29T13:00:00Z';
  assert.equal(await m.api.handleLiveVideo(m.channel, video), true); assert.equal(m.channel.liveStatus, 'ENDED'); assert.equal(m.jobs.length, 1);
});

test('paused, disabled or deleting accounts cannot create live jobs and ownership is enforced', async () => {
  for (const state of ['paused', 'disabled', 'deleted']) {
    const m = monitor(); if (state === 'paused') m.channel.active = false;
    if (state === 'disabled') m.channel.liveClippingEnabled = false;
    if (state === 'deleted') m.setDeleted(true);
    await m.api.queueLiveCapture(m.channel, { id: 'liveVideo01' }); assert.equal(m.jobs.length, 0);
  }
  const m = monitor(); await m.api.queueLiveCapture(m.channel, { id: 'liveVideo01' });
  assert.equal(await m.api.liveJobAllowed(m.jobs[0]), true);
  assert.equal(await m.api.liveJobAllowed({ ...m.jobs[0], userId: 'another-user' }), false);
  m.channel.liveClippingEnabled = false; assert.equal(await m.api.liveJobAllowed(m.jobs[0]), false);
});

test('queue delivery recovers the same live job and discovery errors remain safe', async () => {
  const m = monitor(); m.setFail(true); await m.api.queueLiveCapture(m.channel, { id: 'liveVideo01' });
  assert.equal(m.captures[0].status, 'QUEUEING'); m.setFail(false); await m.api.checkLiveChannel(m.channel);
  assert.equal(m.jobs.length, 1); assert.equal(m.captures[0].status, 'QUEUED');
  m.jobs[0].status = 'FAILED';
  m.setError(true); await m.api.checkLiveChannel(m.channel); assert.equal(m.channel.liveStatus, 'ERROR');
  assert.ok(!m.channel.liveError.includes('provider secret'));
});

test('live polling does not run a second extractor while a capture is queued or processing', async () => {
  const m = monitor();
  await m.api.queueLiveCapture(m.channel, { id: 'liveVideo01' });
  m.setError(true);
  for (const status of ['QUEUED', 'TRANSCRIBING', 'GENERATING']) {
    m.jobs[0].status = status;
    await m.api.checkLiveChannel(m.channel);
    assert.notEqual(m.channel.liveStatus, 'ERROR');
    assert.equal(m.jobs.length, 1);
  }
});

test('bounded recorder produces playable video of the requested duration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-capture-'));
  const { captureStream } = require('../server/services/liveCaptureService');
  try {
    const source = path.join(dir, 'fixture.mp4'), outputPath = path.join(dir, 'capture.mp4');
    const made = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:d=4:r=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', source], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    await captureStream({ inputUrl: source, audioUrl: source, outputPath, durationSec: 2 });
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name,width,height', '-of', 'json', outputPath], { encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    const info = JSON.parse(probe.stdout);
    // Stream copying can retain up to two reordered frames beyond the requested endpoint.
    assert.ok(Math.abs(Number(info.format.duration) - 2) <= .25);
    assert.equal(info.streams.find(stream => stream.width)?.width, 320);
    assert.ok(info.streams.some(stream => stream.codec_name === 'aac'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('live preparation supports separate HLS audio and video and rejects untrusted addresses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-prepare-'));
  let mediaHost = 'manifest.googlevideo.com';
  const h = load('liveCaptureService', { './youtubeDownloader': {
    getYtDlpPath: () => 'yt-dlp', buildYtDlpBaseArgs: () => [], resolveYouTubeCookieFile: () => ({ valid: false }),
    runCommand: async () => ({ stdout: JSON.stringify({ id: 'liveVideo01', is_live: true, channel_id: 'channel', formats: [
      { url: `https://${mediaHost}/video`, height: 720, vcodec: 'avc1', acodec: 'none' },
      { url: `https://${mediaHost}/audio`, vcodec: 'none' },
    ] }) }),
  } });
  vm.runInContext('captureStream = async options => { globalThis.options = options; };', h);
  const args = { payload: { metadata: { liveVideoId: 'liveVideo01', liveChannelId: 'channel' } }, sourceDir: dir, isCancelled: async () => false, onProgress: async () => {} };
  try {
    const payload = await h.module.exports.prepareLiveCapture(args);
    assert.equal(payload.sourceType, 'upload'); assert.equal(h.options.durationSec, 120);
    assert.equal(h.options.audioUrl, 'https://manifest.googlevideo.com/audio');
    mediaHost = '127.0.0.1';
    await assert.rejects(h.module.exports.prepareLiveCapture(args), /unsupported live media address/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('turning live clipping off interrupts an active recording', async () => {
  const { EventEmitter } = require('node:events'); let killed = false;
  const child = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => { killed = true; child.emit('close', 1); };
  const h = load('liveCaptureService', { 'node:child_process': { spawn: () => child }, './youtubeDownloader': { getFfmpegPath: () => 'ffmpeg' } });
  await assert.rejects(h.module.exports.captureStream({ inputUrl: 'https://manifest.googlevideo.com/video', outputPath: 'unused', durationSec: 120, isCancelled: async () => true }), /Job cancelled by user/);
  assert.equal(killed, true);
});

test('expired cookie lookup retries a public client without forwarding the cookies', async () => {
  const calls = [];
  const channelId = 'UC' + 'a'.repeat(22);
  const h = load('liveCaptureService', { './youtubeDownloader': {
    getYtDlpPath: () => 'yt-dlp', resolveYouTubeCookieFile: () => ({ valid: true, path: 'private-cookies' }),
    buildYtDlpBaseArgs: options => options,
    runCommand: async (command, options) => {
      calls.push(options);
      if (calls.length === 1) throw Error('Sign in to confirm you are not a bot');
      return { stdout: JSON.stringify({ id: 'liveVideo01', channel_id: channelId, is_live: true }) };
    },
  } });
  assert.equal((await h.module.exports.findChannelLive(channelId)).is_live, true);
  assert.equal(calls.length, 2); assert.equal(calls[0].cookiePath, 'private-cookies');
  assert.equal(calls[1].cookiePath, null); assert.equal(calls[1].playerClient, 'android_vr,ios_producer');
});

test('live lookup errors identify the failure without exposing provider output', () => {
  const { lookupError } = require('../server/services/liveCaptureService');
  for (const [text, code] of [
    ['yt-dlp timed out after 45s', 'LIVE_LOOKUP_TIMEOUT'],
    ['unrecognized arguments: --flag', 'LIVE_DOWNLOADER_UNAVAILABLE'],
    ["Sign in to confirm you're not a bot https://private.example/token", 'LIVE_AUTH_REQUIRED'],
    ['HTTP Error 403 https://private.example/token', 'LIVE_ACCESS_BLOCKED'],
    ['unexpected private provider details', 'LIVE_LOOKUP_FAILED'],
  ]) {
    const error = lookupError(new Error(text));
    assert.equal(error.code, code); assert.equal(error.liveLookupError, true);
    assert.ok(!error.message.includes('private'));
  }
  const diagnostic = lookupError(new Error('ERROR: server at 192.0.2.4 rejected https://private.example/token password=example-value a'.repeat(2) + '1234567890abcdefghijklmnopqrstuv'));
  assert.ok(!diagnostic.diagnostic.includes('192.0.2.4'));
  assert.ok(!diagnostic.diagnostic.includes('private.example'));
  assert.ok(!diagnostic.diagnostic.includes('example-value'));
  assert.ok(!diagnostic.diagnostic.includes('1234567890abcdefghijklmnopqrstuv'));
});

test('missing extractor ownership is corrected only after official API verification', async () => {
  const channelId = 'UC' + 'a'.repeat(22); let actualOwner = channelId;
  const h = load('liveCaptureService', {
    axios: { get: async () => ({ data: { items: [{ snippet: { channelId: actualOwner, title: 'Verified live', liveBroadcastContent: 'live' } }] } }) },
    './youtubeDownloader': {
      getYtDlpPath: () => 'yt-dlp', resolveYouTubeCookieFile: () => ({ valid: false }), buildYtDlpBaseArgs: () => [],
      runCommand: async () => ({ stdout: JSON.stringify({ id: 'liveVideo01', is_live: true }) }),
    },
  }, { process: { env: { YOUTUBE_API_KEY: 'test-only' } } });
  assert.equal((await h.module.exports.findChannelLive(channelId)).channel_id, channelId);
  actualOwner = 'UC' + 'b'.repeat(22);
  await assert.rejects(h.module.exports.findChannelLive(channelId), error => error.diagnostic?.includes('ownership could not be verified'));
});

test('metadata-only responses retry public formats and accept a source above 720p for downscaling', async () => {
  let calls = 0; const requests = [];
  const h = load('liveCaptureService', { './youtubeDownloader': {
    getYtDlpPath: () => 'yt-dlp', resolveYouTubeCookieFile: () => ({ valid: false }), buildYtDlpBaseArgs: options => options,
    runCommand: async (command, options) => {
      if (command === 'deno') return { stdout: 'deno 2.3.0' };
      requests.push(options); calls++;
      return { stdout: JSON.stringify({ id: 'liveVideo01', channel_id: 'creator', is_live: true,
        requested_formats: calls === 1 ? [] : [{ url: 'https://manifest.googlevideo.com/source', height: 1080, vcodec: 'avc1', acodec: 'aac' }] }) };
    },
  } });
  vm.runInContext('captureStream = async options => { globalThis.recording = options; };', h);
  const payload = await h.module.exports.prepareLiveCapture({ payload: { metadata: { liveVideoId: 'liveVideo01', liveChannelId: 'creator' } },
    sourceDir: os.tmpdir(), isCancelled: async () => false, onProgress: async () => {} });
  assert.equal(calls, 2); assert.equal(payload.sourceType, 'upload');
  assert.equal(h.recording.inputUrl, 'https://manifest.googlevideo.com/source');
  assert.ok(!requests[0].extraArgs.includes('--ignore-no-formats-error'));
  assert.equal(requests[1].cookiePath, null);
});

test('recording logs redacted errors for both source attempts', async () => {
  const logs = [];
  const h = load('liveCaptureService', { './youtubeDownloader': {
    getYtDlpPath: () => 'yt-dlp', resolveYouTubeCookieFile: () => ({ valid: true }), buildYtDlpBaseArgs: options => options,
    runCommand: async command => {
      if (command === 'deno') return { stdout: 'deno 2.3.0' };
      throw Error('ERROR: Sign in to confirm you are not a bot https://private.example/secret token=private-value');
    },
  } }, { console: { warn: line => logs.push(line) } });
  await assert.rejects(h.module.exports.prepareLiveCapture({ payload: { metadata: { liveVideoId: 'liveVideo01' } },
    isCancelled: async () => false, onProgress: async () => {} }), /LIVE_AUTH_REQUIRED/);
  assert.equal(logs.length, 3);
  assert.ok(logs[1].includes('default: LIVE_AUTH_REQUIRED'));
  assert.ok(logs[2].includes('public clients: LIVE_AUTH_REQUIRED'));
  assert.ok(!logs.join('\n').includes('private.example'));
  assert.ok(!logs.join('\n').includes('private-value'));
});

test('YouTube arguments enable each JavaScript runtime separately', () => {
  const { buildYtDlpBaseArgs } = require('../server/services/youtubeDownloader');
  const args = buildYtDlpBaseArgs({ targetUrl: 'https://www.youtube.com/watch?v=liveVideo01', simulate: true });
  assert.deepEqual(args.flatMap((arg, i) => arg === '--js-runtimes' ? [args[i + 1]] : []), ['deno', 'node']);
});

test('cheap live discovery verifies the owner and uses videos.list instead of search', async () => {
  const channelId = 'UC' + 'a'.repeat(22), calls = [];
  const h = load('liveCaptureService', { axios: { get: async (url, options) => {
    calls.push(url);
    if (url.includes('/channel/')) return { data: '"videoId":"liveVideo01"' };
    return { data: { items: [{ id: 'liveVideo01', snippet: { channelId, title: 'Verified live', liveBroadcastContent: 'live' } }] } };
  } }, './youtubeDownloader': { runCommand: async () => { throw Error('Expensive extractor should not run'); } } }, { process: { env: { YOUTUBE_API_KEY: 'fixture' } } });
  const result = await h.module.exports.findChannelLive(channelId);
  assert.equal(result.is_live, true); assert.equal(result.channel_id, channelId);
  assert.equal(calls.length, 2); assert.ok(calls.every(url => !url.includes('/search')));
});

test('offline discovery logs the public API response without logging the request key', async () => {
  const logs=[], channelId='UC'+'a'.repeat(22);
  const response={items:[{id:'testVideo01',snippet:{channelId,liveBroadcastContent:'none'}}]};
  const h=load('liveCaptureService',{axios:{get:async url=>({data:url.includes('/channel/')?'"videoId":"testVideo01"':response})}},
    {process:{env:{YOUTUBE_API_KEY:'private-api-key'}},console:{info:(...args)=>logs.push(args.join(' ')),warn(){}}});
  assert.equal(await h.module.exports.findChannelLive(channelId),null);
  assert.equal(logs.length,1);assert.ok(logs[0].includes(JSON.stringify(response)));assert.ok(!logs[0].includes('private-api-key'));
});

test('manual archive test records only 60 seconds and normal live mode rejects an archive', async () => {
  const h=load('liveCaptureService',{'./youtubeDownloader':{
    getYtDlpPath:()=> 'yt-dlp',resolveYouTubeCookieFile:()=>({valid:false}),buildYtDlpBaseArgs:()=>[],
    runCommand:async()=>({stdout:JSON.stringify({id:'testVideo01',channel_id:'channel',is_live:false,formats:[{url:'https://manifest.googlevideo.com/source',height:720,vcodec:'avc1',acodec:'aac'}]})}),
  }});
  vm.runInContext('captureStream = async options => { globalThis.recording = options; };',h);
  const options={sourceDir:os.tmpdir(),isCancelled:async()=>false,onProgress:async()=>{},payload:{metadata:{testVideoId:'testVideo01',testChannelId:'channel'}}};
  const payload=await h.module.exports.prepareLiveCapture({...options,testMode:true});
  assert.equal(h.recording.durationSec,60);assert.equal(payload.videoDurationSec,60);
  await assert.rejects(h.module.exports.prepareLiveCapture({...options,payload:{metadata:{liveVideoId:'testVideo01',liveChannelId:'channel'}}}),/no longer live/);
});
