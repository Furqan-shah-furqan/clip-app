const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const {createRequire} = require('node:module');

function monitor() {
  const channel = {id:'monitor',userId:'owner',channelId:'UC'+'a'.repeat(22),active:true,createdAt:new Date('2026-01-01'),uploadsPlaylistId:'uploads',hubSecret:'test-secret'};
  const videos = new Map(), jobs = new Map(), queued = [];
  let failQueue = false;
  let apiVideo = {id:'newVideo001',snippet:{channelId:channel.channelId,publishedAt:'2026-02-01T00:00:00Z',title:'New upload'},contentDetails:{duration:'PT2M'},status:{uploadStatus:'processed'}};
  const prisma = {
    $queryRaw:async()=>[],
    $transaction:async callback=>callback(prisma),
    creatorChannel:{findUnique:async()=>channel,update:async()=>channel,findMany:async options=>options?.cursor ? [] : [channel]},
    creatorVideo:{
      findUnique:async ({where})=> where.id ? videos.get(where.id) : [...videos.values()].find(v=>v.videoId===where.creatorChannelId_videoId.videoId),
      create:async ({data})=>{if([...videos.values()].some(v=>v.videoId===data.videoId)) throw Object.assign(Error(),{code:'P2002'});const v={id:'video-'+videos.size,...data};videos.set(v.id,v);return v;},
      update:async ({where,data})=>Object.assign(videos.get(where.id),data),
      updateMany:async ({where,data})=>{const v=videos.get(where.id);if(v?.generationJobId===where.generationJobId)Object.assign(v,data);},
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
  const context={require:name=>dependencies[name] || realRequire(name),module:{exports:{}},process:{env:{YOUTUBE_API_KEY:'test-only'}},console:{info(){},warn(){},error(){}},URL,URLSearchParams,Buffer,setTimeout,setInterval};
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),context);
  return {api:context.module.exports,channel,videos,jobs,queued,entry:{videoId:apiVideo.id,channelId:channel.channelId,title:'New upload'},setVideo:value=>apiVideo=value,video:()=>apiVideo,setQueueFailure:value=>failQueue=value};
}

test('new upload automatically creates one owned job and repeat delivery creates no duplicates',async()=>{
  const m=monitor();await m.api.enqueueUpload(m.channel,m.entry);await m.api.enqueueUpload(m.channel,m.entry);
  assert.equal(m.jobs.size,1);assert.equal(m.videos.size,1);assert.equal(m.queued.length,1);
  const job=[...m.jobs.values()][0];assert.equal(job.userId,'owner');assert.equal(job.requestJson.maxClips,3);assert.equal(job.requestJson.videoDurationSec,120);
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
