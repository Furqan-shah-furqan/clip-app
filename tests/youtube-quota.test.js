const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const { createYouTubeClipSession } = require('../server/services/youtubeClipSession');
const root = path.resolve(__dirname, '..');
const sourceUrl = 'https://www.youtube.com/watch?v=CUXbgqvVOrU';
const limit = () => Object.assign(new Error('HTTP 429'), { code: 'FAST_DOWNLOAD_LIMIT' });

function loadService(name, extra = {}) {
  const filename = path.join(root, 'server/services', name + '.js');
  const context = vm.createContext({ require: createRequire(filename), module: {exports:{}},
    __dirname: path.dirname(filename), console: {log(){},warn(){},error(){}},
    process: { platform: process.platform, env: { RAPIDAPI_KEY:'test-only-key' } },
    setTimeout, clearTimeout, URL, Buffer, ...extra });
  vm.runInContext(fs.readFileSync(filename,'utf8'),context);
  return context;
}

test('actual trim downloader stops on its first 429 and returns a typed error', async () => {
  const filename = path.join(root,'server/services/smartClipService.js');
  const realRequire = createRequire(filename);
  let calls = 0, waits = 0;
  const h = loadService('smartClipService', {
    require: name => name === 'axios' ? { get: async () => {
      calls++; throw Object.assign(new Error('HTTP 429'), {response:{status:429}});
    } } : realRequire(name),
    setTimeout: () => { waits++; throw new Error('unexpected retry'); },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'quota-trim-'));
  try {
    await assert.rejects(h.module.exports.downloadTrimmedClipViaRapidApi({
      sourceUrl, startTime:'00:01:31', endTime:'00:02:00', destinationDir:dir,
    }), e => e.code === 'FAST_DOWNLOAD_LIMIT');
    assert.equal(calls,1); assert.equal(waits,0);
    assert.deepEqual(fs.readdirSync(dir),[]);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('four moments reuse one fallback source and retain original timestamps', async () => {
  let attempts = 0, downloads = 0, fallbackMessages = 0;
  const rendered = [], cleaned = [];
  const session = createYouTubeClipSession({ sourceUrl, sourceDir:'/tmp/quota-job',
    onFallback:()=>fallbackMessages++, cleanup:p=>cleaned.push(p),
    download:async options=>{
      downloads++; assert.equal(options.skipFast,true); return options.targetPath;
    },
    generate:async options=>{
      if (options.inputPath === sourceUrl) { attempts++; throw limit(); }
      rendered.push(options); return {fileName:'clip.mp4'};
    },
  });
  for(const start of [91,108,49,74]) {
    await session.generate({sourceUrl,inputPath:sourceUrl,startTime:start,endTime:start+30});
  }
  session.dispose();
  assert.equal(attempts,1); assert.equal(downloads,1); assert.equal(fallbackMessages,1);
  assert.deepEqual(rendered.map(x=>x.startTime),[91,108,49,74]);
  assert.ok(rendered.every(x=>x.endTime-x.startTime===30));
  assert.deepEqual(cleaned,[path.join('/tmp/quota-job','quota_fallback_source.mp4')]);
});

test('successful trim and rendering errors do not trigger a full download', async () => {
  let downloads=0;
  const options={sourceUrl,sourceDir:'/tmp/quota-job',download:async()=>{downloads++;}};
  const success=createYouTubeClipSession({...options,generate:async()=>({fileName:'ok.mp4'})});
  assert.equal((await success.generate({})).fileName,'ok.mp4'); success.dispose();
  const failure=createYouTubeClipSession({...options,generate:async()=>{throw new Error('FFmpeg failed');}});
  await assert.rejects(failure.generate({}),/FFmpeg failed/); failure.dispose();
  assert.equal(downloads,0);
});

test('unavailable trim provider falls back to one downloaded source without changing timestamps', async () => {
  let downloads = 0;
  const session = createYouTubeClipSession({
    sourceUrl, sourceDir: os.tmpdir(), cleanup() {},
    download: async options => { downloads++; return options.targetPath; },
    generate: async options => {
      if (!options.inputPath) throw Object.assign(new Error('No API key'), { code: 'YOUTUBE_SOURCE_UNAVAILABLE' });
      return { start: options.startTime, inputPath: options.inputPath };
    },
  });
  try {
    assert.equal((await session.generate({ startTime: 21 })).start, 21);
    assert.equal((await session.generate({ startTime: 42 })).start, 42);
    assert.equal(downloads, 1);
  } finally { session.dispose(); }
});

test('creator generation can render eight clips from a long upload and can use duration without a transcript', async () => {
  for (const mode of ["transcript", "no-transcript", "blocked-source"]) {
    const missingTranscript = mode !== "transcript";
    let renderAttempts = 0;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-generation-'));
    const workspace = { sourceDir: path.join(dir, 'source'), clipsDir: path.join(dir, 'clips'), tempDir: path.join(dir, 'tmp') };
    const realRequire = createRequire(path.join(root, 'server/services/smartGenerationService.js'));
    const h = loadService('smartGenerationService', {
      setTimeout: callback => setTimeout(callback, 0),
      require: name => {
        if (name === '../utils/paths') return { ...realRequire(name), exportsDir: path.join(dir, 'exports'), getJobWorkspace: () => workspace };
        if (name === './smartClipRanker') return {
          getDynamicClipQuota: () => 30,
          findSmartClipMoments: () => missingTranscript ? [] : Array.from({ length: 20 }, (_, i) => ({ startSec: i * 60, endSec: i * 60 + 30, score: 90 })),
        };
        if (name === './youtubeClipSession') return { createYouTubeClipSession: () => ({
          dispose() {},
          generate: async options => {
            renderAttempts++;
            if (mode === "blocked-source") {
              const cause = Object.assign(new Error("Duration limit"), {code: "YOUTUBE_INFO_DURATION_LIMIT"});
              throw Object.assign(new Error("Source unavailable", {cause}), {code: "YOUTUBE_SOURCE_EXHAUSTED"});
            }
            const fileName = `clip-${options.startTime.replace(/:/g, '-')}.mp4`;
            const outputPath = path.join(workspace.clipsDir, fileName);
            fs.writeFileSync(outputPath, 'fixture');
            return { fileName, outputPath };
          },
        }) };
        return realRequire(name);
      },
    });
    vm.runInContext(`
      getYouTubeSmartTranscript = async () => [];
      getLocalSmartTranscript = async (inputPath) => inputPath.includes("clip-00-06-25")
        ? []
        : [{ start: 0, end: 3, text: "We were driving home. I can't believe the car landed there!" }];
    `, h);
    try {
      const result = await h.module.exports.runSmartGeneration({ generationJobId: 'creator', payload: {
        sourceType: 'youtube', sourceUrl, maxClips: 8, videoDurationSec: 3600,
        metadata: { creatorVideoId: 'upload', duration: 3600 },
      } });
      if (mode === "blocked-source") {
        assert.equal(result.needsUpload, true);
        assert.match(result.message, /standard duration limit/);
        assert.equal(renderAttempts, 1);
        assert.equal(result.suggestions.length, 8);
        continue;
      }
      assert.equal(result.success, true);
      assert.equal(result.clips.length, 8);
      if (missingTranscript) {
        assert.ok(result.suggestions.every(s => s.reason === 'time-based fallback'));
        assert.equal(result.clips[0].title, 'Moment at 00:06:25');
        assert.equal(result.clips[1].title, "I can't believe the car landed there!");
        assert.equal(result.clips[1].hook, result.clips[1].title);
        assert.equal(result.clips[1].captions[0].text, "We were driving home. I can't believe the car landed there!");
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('failed fallback is not retried for every moment and partial source is cleaned', async () => {
  let downloads=0, attempts=0, cleaned=0;
  const session=createYouTubeClipSession({sourceUrl,sourceDir:'/tmp/quota-job',
    generate:async()=>{attempts++;throw limit();},
    download:async()=>{downloads++;throw new Error('alternate unavailable');}, cleanup:()=>cleaned++,
  });
  for(let i=0;i<4;i++) await assert.rejects(session.generate({}),(error) => error.code === "YOUTUBE_SOURCE_EXHAUSTED" && error.cause.message === "alternate unavailable");
  session.dispose();
  assert.equal(attempts,1); assert.equal(downloads,1); assert.equal(cleaned,1);
});

test('cancellation during source download prevents rendering and allows cleanup', async () => {
  let cancelled=false, renders=0, cleaned=0;
  const session=createYouTubeClipSession({sourceUrl,sourceDir:'/tmp/quota-job',
    isCancelled:()=>cancelled,
    generate:async()=>{renders++;throw limit();},
    download:async o=>{cancelled=true;return o.targetPath;},cleanup:()=>cleaned++,
  });
  await assert.rejects(session.generate({}),/Job cancelled by user/);
  session.dispose(); assert.equal(renders,1); assert.equal(cleaned,1);
});

test('source downloader skips FAST even if YTStream fails, and honors job destination', async () => {
  const realRequire=createRequire(path.join(root,'server/services/youtubeDownloader.js'));
  const h=loadService('youtubeDownloader', {require:name => name === './youtubeInfoDownload'
    ? {fetchFromYouTubeInfo:async()=>{throw Error('unavailable');}} : realRequire(name)});
  vm.runInContext(`
    var calls=[];
    fetchFromFastDownloader=async()=>{calls.push('FAST');throw Error('must not call FAST');};
    fetchFromYtStream=async()=>{calls.push('YTStream');throw Error('unavailable');};
    downloadViaYtDlp=async o=>{calls.push('yt-dlp');return o.targetPath;};
  `,h);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'quota-source-'));
  try {
    const targetPath=path.join(dir,'source.mp4');
    const result=await h.module.exports.downloadYouTubeSource({sourceUrl,targetPath,skipFast:true});
    assert.equal(result,targetPath);
    assert.deepEqual(Array.from(h.calls),['YTStream','yt-dlp']);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('full-source fallback produces a real clip at the original source offset', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'quota-render-'));
  const oldDisable=process.env.DISABLE_OPENCV_REFRAME;
  process.env.DISABLE_OPENCV_REFRAME='true';
  const {smartGenerateClip}=require('../server/services/smartClipService');
  let session;
  try {
    const source=path.join(dir,'fixture.mp4');
    const made=spawnSync('ffmpeg',['-y','-f','lavfi','-i','color=c=red:s=160x160:d=2:r=10',
      '-f','lavfi','-i','color=c=blue:s=160x160:d=2:r=10',
      '-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[v]','-map','[v]',
      '-c:v','libx264','-threads','1',source],{encoding:'utf8'});
    assert.equal(made.status,0,made.stderr);
    session=createYouTubeClipSession({sourceUrl,sourceDir:dir,
      download:async o=>{fs.copyFileSync(source,o.targetPath);return o.targetPath;},
      generate:async o=>{if(o.inputPath===sourceUrl)throw limit();return smartGenerateClip(o);},
    });
    const result=await session.generate({sourceUrl,inputPath:sourceUrl,
      startTime:'00:00:02',endTime:'00:00:03',aspectRatio:'1:1',outputDir:dir});
    const probe=spawnSync('ffprobe',['-v','error','-show_entries','format=duration',
      '-of','default=nw=1:nk=1',result.outputPath],{encoding:'utf8'});
    assert.equal(probe.status,0,probe.stderr);
    assert.ok(Math.abs(Number(probe.stdout)-1)<.15,probe.stdout);
    const pixel=spawnSync('ffmpeg',['-v','error','-i',result.outputPath,'-vf','scale=1:1',
      '-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','-']);
    assert.equal(pixel.status,0,String(pixel.stderr));
    assert.ok(pixel.stdout[2]>200 && pixel.stdout[0]<30,'clip must show blue at 2s, not red at 0s');
  } finally {
    session?.dispose();
    if(oldDisable===undefined)delete process.env.DISABLE_OPENCV_REFRAME;
    else process.env.DISABLE_OPENCV_REFRAME=oldDisable;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('generation orchestrator keeps successful clips and cleans fallback source', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'quota-job-'));
  const realRequire=createRequire(path.join(root,'server/services/smartGenerationService.js'));
  const workspace={sourceDir:path.join(dir,'source'),clipsDir:path.join(dir,'clips'),tempDir:path.join(dir,'tmp')};
  fs.mkdirSync(workspace.sourceDir,{recursive:true});
  let downloads=0, trims=0, renders=0;
  const generate=async o=>{
    if(o.inputPath===sourceUrl){trims++;throw limit();}
    renders++;
    if(renders===2)throw new Error('one render failed');
    const fileName=`clip-${renders}.mp4`,outputPath=path.join(o.outputDir,fileName);
    fs.writeFileSync(outputPath,'fixture');return {fileName,outputPath};
  };
  const h=loadService('smartGenerationService',{
    setTimeout:callback=>setTimeout(callback,0),
    require:name=>{
      if(name==='../utils/paths')return {...realRequire(name),exportsDir:path.join(dir,'exports'),getJobWorkspace:()=>workspace};
      if(name==='./youtubeClipSession')return {createYouTubeClipSession:options=>createYouTubeClipSession({
        ...options,generate,download:async o=>{
          downloads++;fs.writeFileSync(o.targetPath,'source');return o.targetPath;
        },
      })};
      return realRequire(name);
    },
  });
  try {
    const result=await h.module.exports.runSmartGeneration({generationJobId:'test',payload:{
      sourceType:'youtube',sourceUrl,isContinuation:true,
      segments:[91,108,49,74].map(startSec=>({startSec,endSec:startSec+30,score:80})),
    }});
    assert.equal(result.success,true);assert.equal(result.clips.length,3);
    assert.equal(downloads,1);assert.equal(trims,1);assert.equal(renders,4);
    assert.deepEqual(Array.from(result.clips,c=>c.startSec),[91,49,74]);
    assert.equal(fs.existsSync(path.join(workspace.sourceDir,'quota_fallback_source.mp4')),false);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('new provider source is probed for video and audio before use', async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'info-source-'));
  const filename=path.join(root,'server/services/youtubeDownloader.js');
  const realRequire=createRequire(filename);
  try {
    const fixture=path.join(dir,'av.mp4');
    const made=spawnSync('ffmpeg',['-y','-f','lavfi','-i','color=c=blue:s=160x160:d=1',
      '-f','lavfi','-i','sine=frequency=440:duration=1','-c:v','libx264','-threads','1','-c:a','aac',fixture],{encoding:'utf8'});
    assert.equal(made.status,0,made.stderr);
    const h=loadService('youtubeDownloader',{require:name=>name==='./youtubeInfoDownload'
      ? {fetchFromYouTubeInfo:async()=> 'https://nora82.savenow.to/api/v2/download/test'} : realRequire(name)});
    h.fixture=fixture;
    h.downloads=0;
    vm.runInContext(`
      streamRemoteVideoToFile=async(url,dest)=>{
        if (++downloads === 1) throw Object.assign(new Error("timeout"), {code:"ECONNABORTED"});
        fs.copyFileSync(fixture,dest);
      };
      fetchFromYtStream=async()=>{throw Error('unexpected fallback');};
      downloadViaYtDlp=async()=>{throw Error('unexpected local fallback');};
    `,h);
    const targetPath=path.join(dir,'source.mp4');
    assert.equal(await h.module.exports.downloadYouTubeSource({sourceUrl,targetPath,skipFast:true}),targetPath);
    assert.ok(fs.existsSync(targetPath));
    assert.equal(h.downloads,2);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('a single moment on a long replay uses a verified hosted snippet and retains full-source fallback', async () => {
  for (const rejectsSnippet of [false, true]) {
    const requests = [];
    const rendered = [];
    const session = createYouTubeClipSession({
      sourceUrl, sourceDir: '/tmp/long-replay', videoDurationSec: 4869, singleWindow: true,
      cleanup() {},
      download: async input => {
        requests.push(input);
        if (rejectsSnippet && input.clipWindow) throw Error('Hosted clip window has an unexpected duration.');
        return '/tmp/long-replay/source.mp4';
      },
      generate: async options => {
        if (!rendered.length) {
          rendered.push(null);
          throw limit();
        }
        rendered.push(options);
        return {fileName: 'clip.mp4'};
      },
    });
    await session.generate({clip: {startTime: 607.5, endTime: 637.5}, startTime: 607.5, endTime: 637.5});
    assert.deepEqual(requests[0].clipWindow, {start: 607, end: 638});
    assert.equal(requests.length, rejectsSnippet ? 2 : 1);
    assert.equal(rendered[1].startTime, rejectsSnippet ? 607.5 : 0.5);
    assert.equal(rendered[1].endTime, rejectsSnippet ? 637.5 : 30.5);
    session.dispose();
  }
});

test('one and two facecam exports use the phone preview positions and aspect ratio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facecam-export-'));
  const { smartGenerateClip } = require('../server/services/smartClipService');
  const source = path.join(dir, 'source.mp4');
  const run = (command, args) => {
    const result = spawnSync(command, args);
    assert.equal(result.status, 0, String(result.stderr));
    return result.stdout;
  };
  try {
    run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=480x270:r=10:d=2',
      '-vf', 'drawbox=x=0:y=0:w=120:h=120:color=red:t=fill,drawbox=x=360:y=0:w=120:h=120:color=lime:t=fill',
      '-c:v', 'libx264', '-threads', '1', source]);
    const main = { x: .25, y: 0, width: .5, height: 1 };
    const inset = { x: 0, y: 0, width: .25, height: 4 / 9 };
    const inset2 = { ...inset, x: .75, position: { x: .1, y: .4 } };
    for (const second of [null, inset2]) {
      const { outputPath } = await smartGenerateClip({ inputPath: source, startTime: 0, endTime: 1,
        aspectRatio: '9:16', outputDir: dir, dualView: { main, inset, inset2: second } });
      const size = JSON.parse(run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
        'stream=width,height', '-of', 'json', outputPath]).toString()).streams[0];
      const frame = run('ffmpeg', ['-v', 'error', '-i', outputPath, '-vf', 'scale=360:640',
        '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
      assert.equal(size.width * 16, size.height * 9);
      const color = (x, y) => {
        const rgb = frame.subarray((y * 360 + x) * 3, (y * 360 + x) * 3 + 3);
        return ['red', 'green', 'blue'][rgb.indexOf(Math.max(...rgb))];
      };
      assert.equal(color(230, 16), 'blue');
      assert.equal(color(230, 20), 'red');
      assert.equal(color(340, 20), 'red');
      assert.equal(color(345, 20), 'blue');
      assert.equal(color(280, 136), 'blue');
      assert.equal(color(40, 260), second ? 'green' : 'blue');
      assert.equal(color(34, 260), 'blue');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
