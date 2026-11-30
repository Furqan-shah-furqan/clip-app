const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

test('cookie status uses the real resolver and returns no cookie contents', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cookie-status-'));
  const file = path.join(dir, 'cookies.txt');
  const secret = 'fixture-session-secret-never-returned';
  fs.writeFileSync(file, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\t' + secret);
  const source = path.resolve(__dirname, '../server/routes/clips.js');
  const realRequire = createRequire(source);
  let valid = true;
  const context = { require: name => {
    if (name === '../queue/generationQueue') return {};
    if (name === '../services/youtubeDownloader') return { ...realRequire(name), resolveYouTubeCookieFile: () => ({ valid, path: valid ? file : null }) };
    return realRequire(name);
  }, module: { exports: {} }, __dirname: path.dirname(source), process, console, Buffer, URL, setTimeout, clearTimeout };
  try {
    vm.runInNewContext(fs.readFileSync(source, 'utf8'), context);
    const route = context.module.exports.stack.find(layer => layer.route?.path === '/cookies-status');
    let result;
    route.route.stack[0].handle({}, { json: data => { result = data; } });
    assert.equal(result.configured, true); assert.equal(result.filename, 'cookies.txt');
    assert.equal(result.authCookieCount, 1);
    assert.match(result.fingerprint, /^[a-f0-9]{12}$/); assert.ok(!JSON.stringify(result).includes(secret));
    valid = false;
    route.route.stack[0].handle({}, { json: data => { result = data; } });
    assert.equal(result.configured, false); assert.equal(result.fingerprint, null);
    assert.equal(result.authCookieCount, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
