"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const crypto = require("node:crypto");

const RESERVED = new Set(["accounts", "about", "api", "developer", "direct", "directory", "emails", "explore", "legal", "p", "privacy", "reel", "reels", "stories", "terms", "web"]);
const DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const EXTENSIONS = new Set(["jpg", "png", "gif", "webp", "avif", "heic", "mp4", "webm"]);
const MIME = {
  jpg: ["image/jpeg", "image/jpg"], png: ["image/png"], gif: ["image/gif"],
  webp: ["image/webp"], avif: ["image/avif"], heic: ["image/heic", "image/heif"],
  mp4: ["video/mp4"], webm: ["video/webm"],
};

function checkAbort(signal) {
  if (!signal?.aborted) return;
  const timedOut = signal.reason?.name === "TimeoutError";
  throw new DOMException(timedOut ? "Media download timed out" : "Media download cancelled", timedOut ? "TimeoutError" : "AbortError");
}

function normalizeProfileUrl(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\x00-\x20\\]/.test(value)) throw Error("Invalid Instagram profile URL");
  let url;
  try { url = new URL(value); } catch { throw Error("Invalid Instagram profile URL"); }
  if (url.protocol !== "https:" || !["instagram.com", "www.instagram.com"].includes(url.hostname.toLowerCase()) || url.username || url.password || url.port) throw Error("Expected an HTTPS Instagram profile URL");
  // Inspect the raw path too: URL() normalizes away dot segments. Share query and
  // fragment data never reaches the browser command or stored canonical URL.
  const rawPath = /^https:\/\/[^/?#]+([^?#]*)/i.exec(value)?.[1];
  const match = /^\/([A-Za-z0-9_.]{1,30})\/?$/.exec(rawPath || "");
  if (!match) throw Error("Expected one Instagram profile name");
  const username = match[1].toLowerCase();
  if (username.startsWith(".") || username.endsWith(".") || username.includes("..") || RESERVED.has(username) || DEVICE.test(username)) throw Error("Invalid Instagram profile name");
  return { username, url: `https://www.instagram.com/${username}/` };
}

function mediaUrl(value) {
  if (typeof value !== "string" || value.length > 16384 || /[\x00-\x20\\]/.test(value)) throw Error("Invalid media URL");
  let url;
  try { url = new URL(value); } catch { throw Error("Invalid media URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || !["cdninstagram.com", "cdninstagram.net", "fbcdn.net"].some(domain => url.hostname.endsWith(`.${domain}`))) throw Error("Unsupported media host");
  url.hash = "";
  return url;
}

function identity(item) {
  const id = String(item?.pk ?? "");
  if (!/^\d{1,40}(?:_\d{1,40})?$/.test(id)) throw Error("Invalid stable media ID");
  const mediaType = item?.mediaType === "photo" ? "image" : item?.mediaType;
  if (!["image", "video"].includes(mediaType)) throw Error("Unsupported media type");
  return { id, mediaType, directory: mediaType === "video" ? "Videos" : "Photos" };
}

// Check every existing path component; never traverse a symlink or Windows junction.
async function safeDirectory(directory, create = false) {
  const absolute = path.resolve(directory);
  const root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try { stat = await fsp.lstat(current); }
    catch (error) {
      if (error.code !== "ENOENT" || !create) throw error;
      try { await fsp.mkdir(current); } catch (mkdirError) { if (mkdirError.code !== "EEXIST") throw mkdirError; }
      stat = await fsp.lstat(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error("Unsafe archive directory");
  }
  return absolute;
}

async function regularFile(filename) {
  try {
    const stat = await fsp.lstat(filename);
    if (stat.isSymbolicLink() || !stat.isFile()) throw Error("Unsafe archive file");
    return stat;
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function digest(filename, signal) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filename, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

function sniff(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "png";
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))) return "gif";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const size = bytes.readUInt32BE(0);
    if (size < 16) return null;
    const brands = [];
    for (let offset = 8; offset + 4 <= Math.min(size, bytes.length); offset += 4) if (offset !== 12) brands.push(bytes.subarray(offset, offset + 4).toString("ascii"));
    if (brands.some(brand => ["avif", "avis"].includes(brand))) return "avif";
    if (brands.some(brand => ["heic", "heix", "hevc", "hevx"].includes(brand))) return "heic";
    if (brands.some(brand => ["isom", "iso2", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "dash"].includes(brand))) return "mp4";
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]))) return "webm";
  return null;
}

async function fetchMedia(url, fetchImpl, signal) {
  let target = mediaUrl(url);
  for (let redirects = 0; redirects <= 4; redirects++) {
    checkAbort(signal);
    let response;
    try { response = await fetchImpl(target.href, { redirect: "manual", credentials: "omit", signal, headers: { Accept: "image/*,video/*" } }); }
    catch { checkAbort(signal); throw Error("Media network request failed"); }
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location || redirects === 4) throw Error("Media redirect limit exceeded");
      try { target = mediaUrl(new URL(location, target).href); } catch { throw Error("Unsupported media redirect"); }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const error = Error(`Media request failed (HTTP ${response.status})`);
      error.status = response.status;
      throw error;
    }
    return response;
  }
  throw Error("Media redirect limit exceeded");
}

async function readReceipt(profileDir, meta, signal) {
  const receiptPath = path.join(profileDir, ".receipts", `${meta.id}.json`);
  const pendingPath = path.join(profileDir, ".receipts", `${meta.id}.pending.json`);
  const finalStat = await regularFile(receiptPath);
  const receiptStat = finalStat || await regularFile(pendingPath);
  if (!receiptStat) return null;
  if (receiptStat.size > 4096) throw Error("Invalid media receipt");
  let receipt;
  try { receipt = JSON.parse(await fsp.readFile(finalStat ? receiptPath : pendingPath, "utf8")); } catch { throw Error("Invalid media receipt"); }
  const extension = String(receipt.filename || "").split(".").at(-1);
  if (receipt.id !== meta.id || receipt.mediaType !== meta.mediaType || !EXTENSIONS.has(extension) || receipt.filename !== `${meta.directory}/${meta.id}.${extension}` || !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0 || !/^[a-f0-9]{64}$/.test(receipt.sha256)) throw Error("Invalid media receipt");
  const file = path.join(profileDir, meta.directory, `${meta.id}.${extension}`);
  const stat = await regularFile(file);
  if (!stat && !finalStat) {
    // A crash after the intent receipt but before publishing the media is retryable.
    await fsp.unlink(pendingPath);
    return null;
  }
  if (!stat || stat.size !== receipt.bytes || await digest(file, signal) !== receipt.sha256) throw Error("Previously downloaded media is missing or changed; existing files were preserved");
  if (!finalStat) {
    await fsp.link(pendingPath, receiptPath);
    await fsp.unlink(pendingPath);
  }
  return { id: meta.id, mediaType: meta.mediaType, filename: receipt.filename, bytes: receipt.bytes, sha256: receipt.sha256, skipped: true };
}

async function downloadMedia(item, profileDir, { signal: suppliedSignal, fetchImpl = fetch, maxBytes = 2 * 1024 * 1024 * 1024, timeoutMs = 10 * 60 * 1000 } = {}) {
  const meta = identity(item);
  mediaUrl(item.url);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error("Invalid media download limits");
  const signal = suppliedSignal ? AbortSignal.any([suppliedSignal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  checkAbort(signal);
  const base = await safeDirectory(profileDir, true);
  const directory = await safeDirectory(path.join(base, meta.directory), true);
  const receipts = await safeDirectory(path.join(base, ".receipts"), true);
  const existing = await readReceipt(base, meta, signal);
  if (existing) return existing;
  // An unverified file must never be overwritten or silently counted as downloaded.
  for (const name of await fsp.readdir(directory)) if (name.startsWith(`${meta.id}.`)) throw Error("Unverified existing media file; existing files were preserved");
  const response = await fetchMedia(item.url, fetchImpl, signal);
  const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const expectedLength = response.headers.get("content-length");
  const declared = expectedLength === null ? null : Number(expectedLength);
  if (declared !== null && (!/^\d+$/.test(expectedLength) || !Number.isSafeInteger(declared) || declared <= 0 || declared > maxBytes)) {
    await response.body?.cancel().catch(() => {});
    throw Error("Invalid or excessive media content length");
  }
  if (!response.body || !Object.values(MIME).some(types => types.includes(contentType))) {
    await response.body?.cancel().catch(() => {});
    throw Error("Response is not supported image/video media");
  }
  const temporary = path.join(directory, `.${meta.id}.${crypto.randomUUID()}.part`);
  let handle;
  let receiptTemp;
  let pendingOwned = false;
  let committed;
  const pendingPath = path.join(receipts, `${meta.id}.pending.json`);
  let bytes = 0;
  let header = Buffer.alloc(0);
  const hash = crypto.createHash("sha256");
  try {
    handle = await fsp.open(temporary, "wx", 0o600);
    for await (const data of response.body) {
      checkAbort(signal);
      const chunk = Buffer.from(data);
      bytes += chunk.length;
      if (bytes > maxBytes) throw Error("Media exceeds download size limit");
      if (header.length < 128) header = Buffer.concat([header, chunk.subarray(0, 128 - header.length)]);
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) { const written = await handle.write(chunk, offset, chunk.length - offset); offset += written.bytesWritten; }
    }
    checkAbort(signal);
    const extension = sniff(header);
    if (!bytes || !extension || !MIME[extension].includes(contentType) || (["mp4", "webm"].includes(extension) ? "video" : "image") !== meta.mediaType) throw Error("Media signature does not match its declared format");
    if (declared !== null && bytes !== declared) throw Error("Media content length mismatch");
    await handle.sync();
    await handle.close();
    handle = null;
    const result = { id: meta.id, mediaType: meta.mediaType, filename: `${meta.directory}/${meta.id}.${extension}`, bytes, sha256: hash.digest("hex"), skipped: false };
    const destination = path.join(directory, `${meta.id}.${extension}`);
    receiptTemp = path.join(receipts, `.${meta.id}.${crypto.randomUUID()}.part`);
    const receiptHandle = await fsp.open(receiptTemp, "wx", 0o600);
    try {
      await receiptHandle.writeFile(JSON.stringify({ version: 1, ...result, skipped: undefined }));
      await receiptHandle.sync();
    } finally { await receiptHandle.close(); }
    await safeDirectory(receipts);
    await fsp.link(receiptTemp, pendingPath);
    pendingOwned = true;
    await safeDirectory(directory);
    // Links publish atomically without replacing existing files. The pending receipt
    // allows a crash between media and receipt publication to recover by SHA256.
    await fsp.link(temporary, destination);
    committed = destination;
    await fsp.link(pendingPath, path.join(receipts, `${meta.id}.json`));
    await fsp.unlink(pendingPath);
    pendingOwned = false;
    return result;
  } catch (error) {
    // A completed file without a receipt remains unverified, and is never accepted on retry.
    if (error.name === "AbortError" || error.name === "TimeoutError") throw error;
    if (error.code) throw Error(committed ? "Could not commit media receipt; completed file was preserved" : "Could not write media archive file");
    if (["Media exceeds download size limit", "Media signature does not match its declared format", "Media content length mismatch", "Unsafe archive directory"].includes(error.message)) throw error;
    throw Error("Media stream or file commit failed");
  } finally {
    await handle?.close().catch(() => {});
    await fsp.unlink(temporary).catch(() => {});
    if (receiptTemp) await fsp.unlink(receiptTemp).catch(() => {});
    if (pendingOwned && !committed) await fsp.unlink(pendingPath).catch(() => {});
  }
}

module.exports = { normalizeProfileUrl, downloadMedia, mediaUrl, identity, safeDirectory };
