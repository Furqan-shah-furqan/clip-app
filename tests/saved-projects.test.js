const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const { createRequire } = require("node:module");

test("saved projects retain edits independently of local JSON and isolate owners", async () => {
  const filename = path.resolve("server/routes/clips.js");
  const nativeRequire = createRequire(filename);
  const routes = new Map();
  const router = Object.fromEntries(["get", "post", "patch", "delete"].map(method =>
    [method, (url, handler) => routes.set(method + " " + url, handler)]));
  const oldDate = "2020-01-01T00:00:00.000Z";
  let legacy = [{ id: "old", userId: "owner", title: "Legacy", createdAt: oldDate }];
  const rows = new Map();
  const compound = (userId, id) => userId + "/" + id;
  const read = (where) => rows.get(compound(where.userId_id.userId, where.userId_id.id));
  const model = {
    createMany: async ({ data }) => {
      for (const row of data) {
        const key = compound(row.userId, row.id);
        if (!rows.has(key)) rows.set(key, row);
      }
    },
    findUnique: async ({ where }) => read(where),
    findFirst: async ({ where }) => [...rows.values()].find(row =>
      row.userId === where.userId && row.id === where.id && !row.deletedAt),
    findMany: async ({ where }) => [...rows.values()].filter(row =>
      row.userId === where.userId && !row.deletedAt),
    upsert: async ({ where, create, update }) => {
      const row = read(where) || { ...create, createdAt: new Date() };
      Object.assign(row, update, { updatedAt: new Date() });
      rows.set(compound(row.userId, row.id), row);
      return row;
    },
    update: async ({ where, data }) => Object.assign(read(where), data, { updatedAt: new Date() }),
    updateMany: async ({ where, data }) => {
      const row = rows.get(compound(where.userId, where.id));
      if (!row || row.deletedAt) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  };
  const prisma = { savedProject: model, $transaction: fn => fn(prisma) };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    process, console, module: { exports: {} },
    require(name) {
      if (name === "express") return { Router: () => router, json: () => {} };
      if (name === "fs") return { existsSync: () => true, readFileSync: () => JSON.stringify(legacy) };
      if (name === "../lib/prisma") return prisma;
      if (name === "../middleware/customerAuth") return {
        enabled: () => true, asyncHandler: fn => fn, lockCustomer: async () => ({}),
      };
      if (name.startsWith(".")) return {};
      return nativeRequire(name);
    },
  }, { filename });

  async function request(method, url, { userId = "owner", id, body } = {}) {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(data) { this.body = JSON.parse(JSON.stringify(data)); },
    };
    await routes.get(method + " " + url)({ user: { id: userId }, params: { id }, body }, res);
    return res;
  }
  const old = await request("get", "/projects");
  assert.equal(old.body.projects[0].createdAt, oldDate);
  const project = await request("post", "/projects/save", { body: {
    title: "Saved in Postgres",
    clips: [{ fileName: "clip.mp4" }],
    clipCaptions: { 0: [{ text: "Original" }] },
  } });
  const id = project.body.project.id;
  assert.equal(project.body.project.durable, true);
  const captionPatch = { index: 0, fileName: "clip.mp4", captions: [{ text: "Edited" }], captionStyle: { fontSize: 32 } };
  assert.equal((await request("patch", "/projects/:id/captions", { userId: "other", id, body: captionPatch })).statusCode, 404);
  assert.equal((await request("patch", "/projects/:id/captions", { id, body: { ...captionPatch, fileName: "another.mp4" } })).statusCode, 404);
  assert.equal((await request("patch", "/projects/:id/captions", { id, body: captionPatch })).body.success, true);
  legacy = [];
  const detail = await request("get", "/projects/:id", { id });
  assert.equal(detail.body.project.clipCaptions[0][0].text, "Edited");
  assert.equal(detail.body.project.captionStyle.fontSize, 32);
  assert.equal((await request("get", "/projects/:id", { userId: "other", id })).statusCode, 404);
  assert.equal((await request("delete", "/projects/:id", { userId: "other", id })).body.deleted, 0);
  assert.equal((await request("delete", "/projects/:id", { id: "old" })).body.deleted, 1);
  legacy = [{ id: "old", userId: "owner", title: "Stale copy", createdAt: oldDate }];
  assert.deepEqual((await request("get", "/projects")).body.projects.map(row => row.id), [id]);
  assert.equal((await request("post", "/projects/save", { body: { id: "old", clips: [] } })).statusCode, 404);
});
