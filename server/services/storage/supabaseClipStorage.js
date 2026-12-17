const fs = require("node:fs");
const path = require("node:path");
const axios = require("axios");

const bucket = "clipflow-media";
const segmentPattern = /^[a-zA-Z0-9_-]+$/;
const generatedClipPattern = /^smart_clip_[a-zA-Z0-9_-]+\.mp4$/;
const captionedClipPattern = /^captioned_[a-zA-Z0-9_-]+\.mp4$/;
const isCaptionedClipName = fileName => captionedClipPattern.test(fileName);
const isStoredClipName = fileName => generatedClipPattern.test(fileName) || isCaptionedClipName(fileName);
const maxClipBytes = 50 * 1000 * 1000;

function isConfigured() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY);
}

function ownerPrefix(userId) {
  if (!userId || !segmentPattern.test(userId)) throw new Error("Invalid clip owner.");
  return `clips/${userId}`;
}

function objectKey(userId, fileName) {
  if (!fileName || !isStoredClipName(fileName)) throw new Error("Invalid generated clip name.");
  return `${ownerPrefix(userId)}/${fileName}`;
}

function storageClient() {
  const url = new URL(process.env.SUPABASE_URL);
  if (url.protocol !== "https:" || !/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname) ||
      url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Invalid Supabase project URL.");
  }
  const secret = process.env.SUPABASE_SECRET_KEY.trim();
  const headers = { apikey: secret };
  if (!secret.startsWith("sb_secret_")) headers.Authorization = `Bearer ${secret}`;
  return axios.create({ baseURL: `${url.origin}/storage/v1`, headers, maxRedirects: 0, timeout: 60000 });
}

async function uploadClip(userId, filePath, { upsert = false } = {}) {
  const key = objectKey(userId, path.basename(filePath));
  const { size } = await fs.promises.stat(filePath);
  if (!size || size > maxClipBytes) throw new Error("Generated clip exceeds the storage limit or is empty.");
  const stream = fs.createReadStream(filePath);
  try {
    await storageClient().post(`/object/${bucket}/${key}`, stream, {
      headers: { "Content-Type": "video/mp4", "Content-Length": size, ...(upsert ? { "x-upsert": "true" } : {}) },
      maxBodyLength: maxClipBytes,
      signal: AbortSignal.timeout(60000),
    });
  } catch (error) {
    throw new Error(`Supabase clip upload failed (${error.response?.status || "connection error"}).`);
  } finally {
    stream.destroy();
  }
}

async function openClip(userId, fileName, { range, signal } = {}) {
  if (!isConfigured() || !isStoredClipName(fileName)) return null;
  const key = objectKey(userId, fileName);
  let response;
  try {
    response = await storageClient().get(`/object/authenticated/${bucket}/${key}`, {
      responseType: "stream", headers: range ? { Range: range } : {}, signal,
      validateStatus: status => [200, 206, 400, 404, 416].includes(status),
    });
  } catch (error) {
    error.response?.data?.destroy?.();
    throw new Error(`Supabase clip read failed (${error.response?.status || "connection error"}).`);
  }
  if (response.status < 400 || response.status === 416) return response;
  response.data.destroy();
  return null;
}

async function signClip(userId, fileName) {
  const key = objectKey(userId, fileName);
  try {
    const { data } = await storageClient().post(`/object/sign/${bucket}/${key}`, { expiresIn: 3600 });
    const resource = `/object/sign/${bucket}/${key}`;
    if (typeof data.signedURL !== "string" || !data.signedURL.startsWith(resource + "?token=")) {
      throw new Error("Unexpected signed URL.");
    }
    return new URL(`/storage/v1${data.signedURL}`, process.env.SUPABASE_URL).href;
  } catch {
    throw new Error("The private clip could not be made available to Instagram.");
  }
}

async function deleteOwnerClips(userId) {
  if (!isConfigured()) return;
  const prefix = ownerPrefix(userId);
  const client = storageClient();
  try {
    while (true) {
      const { data } = await client.post(`/object/list/${bucket}`, { prefix, limit: 100 });
      const files = data.map(file => objectKey(userId, file.name));
      if (!files.length) return;
      await client.delete(`/object/${bucket}`, { data: { prefixes: files } });
    }
  } catch {
    throw new Error("Supabase clip cleanup failed. Retry account deletion.");
  }
}

module.exports = { isConfigured, isCaptionedClipName, isStoredClipName, uploadClip, openClip, signClip, deleteOwnerClips };
