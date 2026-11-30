const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

test('Render secret cookies use a private writable copy and refresh from the secret', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cookie-source-'));
  const secretFile = path.join(dir, 'secret.txt');
  const source = path.resolve(__dirname, '../server/services/youtubeDownloader.js');
  const realRequire = createRequire(source);
  const secretPath = '/etc/secrets/cookies.txt';
  const cookie = value => '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\t' + value;
  const mappedFs = new Proxy(fs, { get(target, name) {
    if (['existsSync', 'statSync', 'openSync', 'readFileSync'].includes(name)) {
      return (file, ...args) => target[name](file === secretPath ? secretFile : file, ...args);
    }
    return target[name];
  } });
  const context = { require: name => name === 'fs' ? mappedFs : realRequire(name),
    module: { exports: {} }, __dirname: path.dirname(source), process: { env: {} }, console, Buffer };
  let writable;
  try {
    fs.writeFileSync(secretFile, cookie('first-fixture-session'));
    vm.runInNewContext(fs.readFileSync(source, 'utf8'), context);
    const resolved = context.module.exports.resolveYouTubeCookieFile();
    writable = resolved.path;
    assert.equal(resolved.valid, true);
    assert.notEqual(writable, secretPath);
    assert.equal(fs.readFileSync(writable, 'utf8'), cookie('first-fixture-session'));
    fs.appendFileSync(writable, '\n# yt-dlp can save refreshed cookies');
    assert.equal(fs.readFileSync(secretFile, 'utf8'), cookie('first-fixture-session'));
    fs.writeFileSync(secretFile, cookie('replacement-fixture-session'));
    assert.equal(context.module.exports.resolveYouTubeCookieFile().path, writable);
    assert.equal(fs.readFileSync(writable, 'utf8'), cookie('replacement-fixture-session'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(writable).mode & 0o777, 0o600);
  } finally {
    if (writable) fs.rmSync(path.dirname(writable), { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
