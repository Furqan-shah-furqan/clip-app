const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { Readable } = require("node:stream");

test("generated and captioned clips use private owner paths for upload, range reads, and account cleanup", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "supabase-clip-"));
  const fileName = "smart_clip_job_123_example.mp4";
  const filePath = path.join(dir, fileName);
  const clip = Buffer.from("example-video");
  const objects = new Map();
  const pathPrefix = "/object/clipflow-media/";
  const captionedName = "captioned_fixture.mp4";
  const captionedPath = path.join(dir, captionedName);
  const ownerKey = `clips/owner/${fileName}`;
  const secret = "sb_secret_test_only";
  const axios = {
    create(options) {
      assert.equal(options.baseURL, "https://example.supabase.co/storage/v1");
      assert.equal(options.headers.apikey, secret);
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.maxRedirects, 0);
      return {
        async post(url, body, request) {
          if (url.startsWith("/object/sign/")) {
            assert.equal(body.expiresIn, 3600);
            const key = url.slice("/object/sign/clipflow-media/".length);
            return { data: { signedURL: objects.has(key) ? url + "?token=temporary" : "https://unexpected.example/?token=temporary" } };
          }
          if (url === "/object/list/clipflow-media") {
            const prefix = body.prefix + "/";
            return { data: [...objects.keys()].filter(key => key.startsWith(prefix))
              .map(key => ({name: key.slice(prefix.length)})) };
          }
          assert.ok(url.startsWith(pathPrefix));
          const data = [];
          for await (const chunk of body) data.push(chunk);
          assert.equal(request.headers["Content-Length"], clip.length);
          assert.equal(request.headers["x-upsert"], url.endsWith(captionedName) ? "true" : undefined);
          objects.set(url.slice(pathPrefix.length), Buffer.concat(data));
        },
        async get(url, request) {
          const key = url.replace("/object/authenticated/clipflow-media/", "");
          if (!objects.has(key)) return { status: 404, data: Readable.from([]) };
          assert.equal(request.headers.Range, "bytes=0-3");
          return { status: 206, data: Readable.from([objects.get(key).subarray(0, 4)]) };
        },
        async delete(url, request) {
          assert.equal(url, "/object/clipflow-media");
          for (const key of request.data.prefixes) objects.delete(key);
        },
      };
    },
  };
  const filename = path.resolve("server/services/storage/supabaseClipStorage.js");
  const context = {
    module: { exports: {} }, URL, AbortSignal,
    process: { env: { SUPABASE_URL: "https://example.supabase.co", SUPABASE_SECRET_KEY: secret } },
    require: name => name === "axios" ? axios : require(name),
  };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), context, { filename });
  const storage = context.module.exports;
  try {
    await fs.promises.writeFile(filePath, clip);
    await storage.uploadClip("owner", filePath);
    assert.deepEqual(objects.get(ownerKey), clip);
    await fs.promises.writeFile(captionedPath, clip);
    await storage.uploadClip("owner", captionedPath, { upsert: true });
    assert.deepEqual(objects.get(`clips/owner/${captionedName}`), clip);
    assert.equal(await storage.signClip("owner", captionedName), `https://example.supabase.co/storage/v1/object/sign/clipflow-media/clips/owner/${captionedName}?token=temporary`);
    await assert.rejects(storage.signClip("other", captionedName), /private clip could not be made available/);
    assert.equal(await storage.openClip("other", captionedName), null);
    await fs.promises.unlink(filePath);
    const response = await storage.openClip("owner", fileName, { range: "bytes=0-3" });
    assert.equal(response.status, 206);
    const bytes = [];
    for await (const chunk of response.data) bytes.push(chunk);
    assert.deepEqual(Buffer.concat(bytes), clip.subarray(0,4));
    assert.equal(await storage.openClip("other", fileName), null);
    assert.equal(await storage.openClip("owner", "../" + fileName), null);
    objects.set(`clips/other/${fileName}`, clip);
    await storage.deleteOwnerClips("owner");
    assert.equal(objects.has(ownerKey), false);
    assert.equal(objects.size, 1);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
