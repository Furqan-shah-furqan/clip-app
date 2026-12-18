const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const {createRequire} = require('node:module');

function monitor({now} = {}) {
  const channel = {id:'monitor',userId:'owner',channelId:'UC'+'a'.repeat(22),active:true,createdAt:new Date('2026-01-01'),uploadsPlaylistId:'uploads',hubSecret:'test-secret'};
  const videos = new Map(), jobs = new Map(), queued = [], captures = [], posts = [];
  let failQueue = false;
  let apiVideo = {id:'newVideo001',snippet:{channelId:channel.channelId,publishedAt:'2026-02-01T00:00:00Z',title:'New upload'},contentDetails:{duration:'PT2M'},status:{uploadStatus:'processed'}};
  const prisma = {
    $queryRaw:async()=>[],
    $transaction:async callback=>callback(prisma),
    creatorChannel:{findUnique:async()=>channel,findFirst:async({where})=>where.userId===channel.userId && where.id===channel.id ? channel : null,update:async()=>channel,findMany:async options=>options?.cursor ? [] : [channel]},
    creatorLiveCapture:{findMany:async()=>captures,findFirst:async({where})=>captures.find(capture=>capture.videoId===where.videoId)},
    scheduledPost:{findMany:async({where})=>posts.filter(post=>post.userId===where.userId && post.status===where.status &&
      where.platform.in.includes(post.platform) && post.publishedAt>=where.publishedAt.gte && post.publishedAt<=where.publishedAt.lte)},
    creatorVideo:{
      findUnique:async ({where})=> where.id ? videos.get(where.id) : [...videos.values()].find(v=>v.videoId===where.creatorChannelId_videoId.videoId),
      create:async ({data})=>{if([...videos.values()].some(v=>v.videoId===data.videoId)) throw Object.assign(Error(),{code:'P2002'});const v={id:'video-'+videos.size,...data};videos.set(v.id,v);return v;},
      upsert:async ({where,create,update})=>{const current=[...videos.values()].find(v=>v.videoId===where.creatorChannelId_videoId.videoId);if(current)return Object.assign(current,update);const v={id:'video-'+videos.size,...create};videos.set(v.id,v);return v;},
      update:async ({where,data})=>Object.assign(videos.get(where.id),data),
      updateMany:async ({where,data})=>{
        const v=videos.get(where.id);
        if(!v || (where.status && v.status!==where.status) || (where.generationJobId && v.generationJobId!==where.generationJobId)) return {count:0};
        Object.assign(v,data); return {count:1};
      },
      findMany:async()=>[...videos.values()].filter(v=>v.status==='QUEUEING'),
    },
    generationJob:{create:async ({data})=>{const job={id:'job-'+jobs.size,...data};jobs.set(job.id,job);return job;},findUnique:async ({where})=>jobs.get(where.id)},
  };
  const filename=path.resolve(__dirname,'../server/routes/creatorMonitor.js');
  const realRequire=createRequire(filename);
  const dependencies={
    '../lib/prisma':prisma,
    '../middleware/customerAuth':{enabled:()=>true,lockCustomer:async()=>({id:'owner'})},
    '../queue/generationQueue':{addGenerationJob:async id=>{if(failQueue)throw Error('queue offline');queued.push(id);}},
    '../services/creatorLiveService':{handleLiveVideo:async()=>false,checkLiveChannel:async()=>{}},
    '../services/creatorAutoPostService':{reconcileAutoPosts:async()=>{}},
    axios:{get:async url=>({data:url.endsWith('/videos') ? {items:[apiVideo]} : {items:[{contentDetails:{videoId:apiVideo.id,videoPublishedAt:apiVideo.snippet.publishedAt},snippet:{title:'New upload'}}]}})},
  };
  const context={require:name=>dependencies[name] || realRequire(name),module:{exports:{}},process:{env:{YOUTUBE_API_KEY:'test-only'}},console:{log(){},info(){},warn(){},error(){}},URL,URLSearchParams,Buffer,setTimeout,setInterval};
  if (now) context.Date = class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } };
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),context);
  return {api:context.module.exports,channel,videos,jobs,queued,captures,posts,entry:{videoId:apiVideo.id,channelId:channel.channelId,title:'New upload'},setVideo:value=>apiVideo=value,video:()=>apiVideo,setQueueFailure:value=>failQueue=value};
}

test('new upload automatically creates one owned job and repeat delivery creates no duplicates',async()=>{
  const m=monitor();m.channel.autoPostSettings={captionPreset:'bold-cut',autoFacecam:true};
  await m.api.enqueueUpload(m.channel,m.entry);await m.api.enqueueUpload(m.channel,m.entry);
  assert.equal(m.jobs.size,1);assert.equal(m.videos.size,1);assert.equal(m.queued.length,1);
  const job=[...m.jobs.values()][0];assert.equal(job.userId,'owner');assert.equal(job.requestJson.maxClips,3);assert.equal(job.requestJson.videoDurationSec,120);
  assert.equal(job.requestJson.metadata.creatorCaptionPreset,'bold-cut');
  assert.equal(job.requestJson.metadata.creatorAutoFacecam,true);
});

test('notifications count only the owner’s published posts and use the selected calendar day',async()=>{
  const m=monitor({now:'2026-12-18T11:00:00Z'});
  for (const [platform, publishedAt, userId, status] of [
    ['YOUTUBE','2026-12-17T22:00:00Z','owner','PUBLISHED'],
    ['YOUTUBE','2026-12-18T07:00:00Z','owner','PUBLISHED'],
    ['YOUTUBE','2026-12-18T07:00:00Z','another-user','PUBLISHED'],
    ['INSTAGRAM','2026-12-18T08:00:00Z','owner','FAILED'],
    ['INSTAGRAM','2026-12-17T17:00:00Z','owner','PUBLISHED'],
    ['INSTAGRAM','2026-12-11T18:00:00Z','owner','PUBLISHED'],
  ]) m.posts.push({platform,publishedAt:new Date(publishedAt),userId,status});
  const route=m.api.router.stack.find(layer=>layer.route?.path==='/notifications').route.stack[0].handle;
  const res={set(name,value){assert.equal(name,'Cache-Control');assert.equal(value,'no-store');return this;},json(body){this.body=body;}};
  await route({user:{id:'owner'},query:{timeZone:'Asia/Karachi'}},res);
  assert.deepEqual(JSON.parse(JSON.stringify(res.body.notifications)), [
    {day:'2026-12-18',platform:'YOUTUBE',count:2,today:true},
    {day:'2026-12-17',platform:'INSTAGRAM',count:1,today:false},
  ]);
});
test('old videos, live broadcasts, paused and removed channels are skipped',async()=>{
  for(const condition of ['old','live','processing','paused','removed']) {
    const m=monitor();
    if(condition==='old')m.setVideo({...m.video(),snippet:{...m.video().snippet,publishedAt:'2025-01-01'}});
    if(condition==='live')m.setVideo({...m.video(),liveStreamingDetails:{actualStartTime:'2026-02-01'}});
    if(condition==='processing')m.setVideo({...m.video(),status:{uploadStatus:'uploaded'}});
    if(condition==='paused')m.channel.active=false;
    if(condition==='removed')m.channel.deletedAt=new Date();
    await m.api.enqueueUpload(m.channel,m.entry);assert.equal(m.jobs.size,0,condition);
  }
});
test('queue outage retains the job and a later delivery retries the same job',async()=>{
  const m=monitor();m.setQueueFailure(true);await m.api.enqueueUpload(m.channel,m.entry);
  assert.equal([...m.videos.values()][0].status,'QUEUEING');assert.equal([...m.jobs.values()][0].status,'QUEUED');
  m.setQueueFailure(false);await m.api.enqueueUpload(m.channel,m.entry);
  assert.equal(m.jobs.size,1);assert.equal(m.queued[0],'job-0');assert.equal([...m.videos.values()][0].status,'QUEUED');
});
test('playlist fallback discovers a missed upload and does not duplicate it',async()=>{
  const m=monitor();await m.api.checkChannelUploads(m.channel);await m.api.checkChannelUploads(m.channel);
  assert.equal(m.jobs.size,1);assert.equal(m.queued.length,1);
});

test('a replay for a monitored live capture can queue even if the broadcast was seeded as an older upload',async()=>{
  const m=monitor();
  m.channel.liveClippingEnabled=true;
  m.captures.push({id:'capture',videoId:m.entry.videoId});
  m.videos.set('seeded',{id:'seeded',videoId:m.entry.videoId,creatorChannelId:m.channel.id,status:'EXISTING'});
  m.setVideo({...m.video(), snippet:{...m.video().snippet,publishedAt:'2025-12-31T23:50:00Z'},
    liveStreamingDetails:{actualEndTime:'2026-01-01T01:00:00Z'}});
  await m.api.checkChannelUploads(m.channel);
  await m.api.checkChannelUploads(m.channel);
  assert.equal(m.jobs.size,1);
  assert.equal(m.videos.get('seeded').status,'QUEUED');
});

test('background poll recovers pending queue delivery without creating another job',async()=>{
  const m=monitor();m.setQueueFailure(true);await m.api.enqueueUpload(m.channel,m.entry);
  m.setQueueFailure(false);await m.api.pollUploads();
  assert.equal(m.jobs.size,1);assert.deepEqual(m.queued,['job-0']);
  assert.equal([...m.videos.values()][0].status,'QUEUED');
});
test('signed webhook is accepted, tampering rejected, and challenge is returned',async()=>{
  const m=monitor();const body=Buffer.from(`<feed><entry><yt:videoId>newVideo001</yt:videoId><yt:channelId>${m.channel.channelId}</yt:channelId><title>New upload</title></entry></feed>`);
  const signature='sha1='+crypto.createHmac('sha1',m.channel.hubSecret).update(body).digest('hex');
  const response=()=>({sendStatus(code){this.code=code;},type(){return this;},status(code){this.code=code;return this;},send(text){this.text=text;}});
  let res=response();await m.api.receiveWebhook({params:{channelId:m.channel.id},body,get:()=>signature},res);assert.equal(res.code,204);assert.equal(m.jobs.size,1);
  res=response();await m.api.receiveWebhook({params:{channelId:m.channel.id},body:Buffer.from('tampered'),get:()=>signature},res);assert.equal(res.code,403);
  res=response();await m.api.verifyWebhook({params:{channelId:m.channel.id},query:{'hub.mode':'subscribe','hub.topic':`https://www.youtube.com/xml/feeds/videos.xml?channel_id=${m.channel.channelId}`,'hub.verify_token':m.channel.hubSecret,'hub.challenge':'challenge'}},res);assert.equal(res.code,200);assert.equal(res.text,'challenge');
});

async function runTestRoute(m, userId='owner') {
  const route=m.api.router.stack.find(layer=>layer.route?.path==='/:id/test').route.stack[0].handle;
  const response={status(code){this.code=code;return this;},json(body){this.body=body;return this;}};
  await route({user:{id:userId},params:{id:m.channel.id},body:{url:'https://www.youtube.com/watch?v=newVideo001'}},response);
  return response;
}
test('manual creator test queues one bounded clip and rejects duplicate and foreign-owner requests',async()=>{
  const m=monitor();
  assert.equal((await runTestRoute(m,'other-owner')).code,404);
  assert.equal(m.jobs.size,0);
  assert.equal((await runTestRoute(m)).body.success,true);
  const request=[...m.jobs.values()][0].requestJson;
  assert.equal(request.maxClips,1);
  assert.equal(request.metadata.creatorTestMode,true);
  assert.equal(request.metadata.testChannelId,m.channel.channelId);
  assert.equal((await runTestRoute(m)).code,409);
  assert.equal(m.jobs.size,1);
});
test('manual creator test rejects a video from another channel',async()=>{
  const m=monitor();m.setVideo({...m.video(),snippet:{...m.video().snippet,channelId:'UC'+'z'.repeat(22)}});
  assert.equal((await runTestRoute(m)).code,400);
  assert.equal(m.jobs.size,0);
});
