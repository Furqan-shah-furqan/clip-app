const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('YouTube phone crop players follow source time, pause and rate without playing a hidden facecam', () => {
  const code = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const start = code.indexOf('function syncYouTubePreviewPlayers()');
  const end = code.indexOf('function updateEditorPlayButton()', start);
  const states = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
  let elapsed = 1000;
  function player(state, time, rate = 1) {
    const p = { cfReady: true, state, time, rate, seeks: 0 };
    return Object.assign(p, {
      getPlayerState: () => p.state, getCurrentTime: () => p.time, getPlaybackRate: () => p.rate,
      pauseVideo: () => { p.state = states.PAUSED; },
      playVideo: () => { p.state = states.PLAYING; },
      getAvailablePlaybackRates: () => [.75, 1, 1.25, 1.5, 1.75, 2],
      setPlaybackRate: next => { p.rate = next; },
      seekTo: next => { p.time = next; p.seeks++; },
    });
  }
  const source = player(states.PLAYING, 8, 1.5);
  const main = player(states.CUED, 0);
  const first = player(states.CUED, 0);
  const second = player(states.CUED, 0);
  const crops = { inset: { width: .25 }, inset2: null };
  const sync = new Function('window', 'editorYouTubeSourcePlayer', 'editorYouTubePlayers', 'dualViewEnabled',
    'validEditorCrop', 'dualCropRegions', 'performance', code.slice(start, end) + 'return syncYouTubePreviewPlayers;')(
    { YT: { PlayerState: states } }, source, [main, first, second], { checked: true },
    Boolean, crops, { now: () => elapsed });
  sync();
  assert.deepEqual([main, first].map(p => [p.time, p.state, p.rate]), [[8, 1, 1.5], [8, 1, 1.5]]);
  assert.equal(second.state, states.CUED);
  first.time = 7;
  sync();
  assert.equal(first.rate, 1.75);
  assert.equal(first.seeks, 1, 'correct a small offset without seeking');
  elapsed += 1000;
  source.state = states.PAUSED;
  source.time = 38;
  sync();
  sync();
  assert.deepEqual([main, first].map(p => [p.time, p.state, p.seeks]), [[38, 2, 2], [38, 2, 2]]);
  crops.inset2 = crops.inset;
  source.state = states.PLAYING;
  sync();
  assert.deepEqual([second.time, second.state, second.rate], [38, 1, 1.5]);
  const lastSeekCount = second.seeks;
  elapsed += 3000;
  source.time += 8;
  second.state = states.BUFFERING;
  sync();
  assert.equal(second.seeks, lastSeekCount, 'do not restart an iframe while it buffers');
  second.state = states.PLAYING;
  source.state = states.BUFFERING;
  sync();
  assert.equal(main.state, states.PAUSED);
  assert.equal(second.state, states.PAUSED);
});
