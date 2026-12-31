"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { normalizeProfileUrl, downloadMedia, mediaUrl } = require("../media.cjs");

const JPEG = Buffer.from([0xff,0xd8,0xff,0xe0,0,0x10,0x4a,0x46,0x49,0x46,0,1,0xff,0xd9]);
const MP4 = Buffer.concat([Buffer.from([0,0,0,24]), Buffer.from("ftypisom"), Buffer.from([0,0,0,0]), Buffer.from("isommp42"), Buffer.from([0,0,0,8]), Buffer.from("mdat")]);
const URL = "https://scontent.cdninstagram.com/media.jpg?secret=not-for-receipts";
const item = { pk: "123_456", mediaType: "image", url: URL };
async function directory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "igdownload-media-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
function response(data = JPEG, type = "image/jpeg", length = data.length) {
  return new Response(data, { headers: { "content-type": type, ...(length === null ? {} : {"content-length": String(length)}) } });
}

test("profile URLs are canonicalized and path/authority confusions rejected", () => {
  assert.deepEqual(normalizeProfileUrl("https://instagram.com/Valid.User_1/"), { username: "valid.user_1", url: "https://www.instagram.com/valid.user_1/" });
  assert.deepEqual(normalizeProfileUrl("https://www.instagram.com/user/?igsh=abc%3D&utm_source=share#ignored"), { username: "user", url: "https://www.instagram.com/user/" });
  for (const bad of ["valid.user", "http://instagram.com/user/", "https://instagram.com.evil.com/user/", "https://user@instagram.com/user/", "https://instagram.com:444/user/", "https://instagram.com/p/123/", "https://instagram.com/p/", "https://instagram.com/con/", "https://instagram.com/NUL.txt/", "https://instagram.com/../", "https://instagram.com/user/..", "https://instagram.com/user/../other", "https://instagram.com/user/%2e%2e/other", "https://instagram.com/user%2fother/", "https://instagram.com/a..b/", "https://instagram.com/.user/", "https://instagram.com/user./", "https://instagram.com/user\\other/"]) assert.throws(() => normalizeProfileUrl(bad), undefined, bad);
});

test("media URLs accept only HTTPS CDN authorities", () => {
  assert.equal(mediaUrl(URL).hostname, "scontent.cdninstagram.com");
  for (const bad of ["https://127.0.0.1/a.jpg", "http://scontent.cdninstagram.com/a.jpg", "https://cdninstagram.com.evil.com/a.jpg", "https://u:p@scontent.fbcdn.net/a.jpg", "https://scontent.fbcdn.net:8443/a.jpg", "https://instagram.com/a.jpg", "file:///a.jpg"]) assert.throws(() => mediaUrl(bad));
});

test("streams media, verifies receipt, then skips only matching files without network", async t => {
  const dir = await directory(t);
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls++;
    assert.equal(url, URL);
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers.Cookie, undefined);
    return response();
  };
  const first = await downloadMedia(item, dir, { fetchImpl });
  assert.equal(first.filename, "Photos/123_456.jpg");
  assert.equal(first.bytes, JPEG.length);
  assert.equal(first.skipped, false);
  assert.match(first.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(await fs.readFile(path.join(dir, first.filename)), JPEG);
  const receipt = await fs.readFile(path.join(dir, ".receipts/123_456.json"), "utf8");
  assert.equal(receipt.includes("secret"), false);
  assert.equal(receipt.includes("http"), false);
  const second = await downloadMedia({ ...item, url: URL + "&new_signature=1" }, dir, { fetchImpl });
  assert.equal(second.skipped, true);
  assert.equal(calls, 1);
  assert.deepEqual(await fs.readdir(path.join(dir, "Photos")), ["123_456.jpg"]);
});

test("video has independent directory and detected extension", async t => {
  const dir = await directory(t);
  const result = await downloadMedia({ pk: "789", mediaType: "video", url: URL }, dir, { fetchImpl: async () => response(MP4, "video/mp4") });
  assert.equal(result.filename, "Videos/789.mp4");
  assert.equal(result.mediaType, "video");
});

test("interruption between media publication and receipt publication recovers from verified pending receipt", async t => {
  const dir = await directory(t);
  await downloadMedia(item, dir, { fetchImpl: async () => response() });
  await fs.rename(path.join(dir, ".receipts/123_456.json"), path.join(dir, ".receipts/123_456.pending.json"));
  const recovered = await downloadMedia(item, dir, { fetchImpl: async () => { throw Error("No network expected"); } });
  assert.equal(recovered.skipped, true);
  assert.deepEqual(await fs.readdir(path.join(dir, ".receipts")), ["123_456.json"]);
});

test("interruption before media publication clears only its pending receipt and retries", async t => {
  const dir = await directory(t);
  await downloadMedia(item, dir, { fetchImpl: async () => response() });
  await fs.rename(path.join(dir, ".receipts/123_456.json"), path.join(dir, ".receipts/123_456.pending.json"));
  await fs.unlink(path.join(dir, "Photos/123_456.jpg"));
  const recovered = await downloadMedia(item, dir, { fetchImpl: async () => response() });
  assert.equal(recovered.skipped, false);
  assert.deepEqual(await fs.readdir(path.join(dir, ".receipts")), ["123_456.json"]);
});

test("redirects are checked before fetching their target", async t => {
  const dir = await directory(t);
  const calls = [];
  await assert.rejects(downloadMedia(item, dir, { fetchImpl: async url => { calls.push(url); return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/private" } }); } }), /Unsupported media redirect/);
  assert.equal(calls.length, 1);
});

test("legitimate CDN redirect preserves no-credential request options", async t => {
  const dir = await directory(t);
  let calls = 0;
  const result = await downloadMedia(item, dir, { fetchImpl: async (_url, options) => {
    assert.equal(options.credentials, "omit");
    calls++;
    return calls === 1 ? new Response(null, { status: 302, headers: { location: "https://video.fbcdn.net/file" } }) : response();
  } });
  assert.equal(result.skipped, false);
  assert.equal(calls, 2);
});

test("rejects HTML responses and HTML disguised as JPEG, with no final or partial files", async t => {
  for (const type of ["text/html", "image/jpeg"]) {
    const dir = await directory(t);
    await assert.rejects(downloadMedia(item, dir, { fetchImpl: async () => response(Buffer.from("<html>login required</html>"), type) }), /not supported|signature/);
    assert.deepEqual(await fs.readdir(path.join(dir, "Photos")), []);
    assert.deepEqual(await fs.readdir(path.join(dir, ".receipts")), []);
  }
});

test("rejects photo/video and MIME/magic mismatches", async t => {
  const dir = await directory(t);
  await assert.rejects(downloadMedia(item, dir, { fetchImpl: async () => response(MP4, "video/mp4") }), /signature/);
  await assert.rejects(downloadMedia(item, dir, { fetchImpl: async () => response(JPEG, "image/png") }), /signature/);
});

test("rejects zero, truncated and excessive responses", async t => {
  const dir = await directory(t);
  await assert.rejects(downloadMedia(item, dir, { fetchImpl: async () => response(Buffer.alloc(0)) }), /content length/);
  await assert.rejects(downloadMedia(item, dir, { fetchImpl: async () => response(JPEG, "image/jpeg", JPEG.length + 1) }), /length mismatch/);
  await assert.rejects(downloadMedia(item, dir, { maxBytes: 4, fetchImpl: async () => response(JPEG, "image/jpeg", null) }), /size limit/);
  assert.deepEqual(await fs.readdir(path.join(dir, "Photos")), []);
});

test("tampered and unknown existing files are preserved and never counted as skipped", async t => {
  const dir = await directory(t);
  const result = await downloadMedia(item, dir, { fetchImpl: async () => response() });
  const damaged = Buffer.alloc(JPEG.length, 0);
  await fs.writeFile(path.join(dir, result.filename), damaged);
  await assert.rejects(downloadMedia(item, dir, { fetchImpl: async () => { throw Error("Must not fetch"); } }), /missing or changed/);
  assert.deepEqual(await fs.readFile(path.join(dir, result.filename)), damaged);
  await fs.writeFile(path.join(dir, "Photos/99.jpg"), JPEG);
  await assert.rejects(downloadMedia({ ...item, pk: "99" }, dir, { fetchImpl: async () => { throw Error("Must not fetch"); } }), /Unverified existing/);
});

test("invalid media IDs and malicious receipt paths never write outside archive", async t => {
  const dir = await directory(t);
  for (const pk of ["../1", "1/a", "NUL", "media", "1:stream", "1.2"]) await assert.rejects(downloadMedia({ ...item, pk }, dir), /Invalid stable/);
  await fs.mkdir(path.join(dir, ".receipts"));
  await fs.writeFile(path.join(dir, ".receipts/123_456.json"), JSON.stringify({ id: "123_456", mediaType: "image", filename: "../../outside.jpg", bytes: 1, sha256: "a".repeat(64) }));
  await assert.rejects(downloadMedia(item, dir), /Invalid media receipt/);
});

test("cancellation stops in-flight stream and removes temporary files", async t => {
  const dir = await directory(t);
  const controller = new AbortController();
  const body = new ReadableStream({ start(stream) { stream.enqueue(JPEG.subarray(0, 5)); }, pull(stream) { controller.abort(); stream.enqueue(JPEG.subarray(5)); stream.close(); } });
  await assert.rejects(downloadMedia(item, dir, { signal: controller.signal, fetchImpl: async () => new Response(body, { headers: { "content-type": "image/jpeg" } }) }), error => error.name === "AbortError");
  assert.deepEqual(await fs.readdir(path.join(dir, "Photos")), []);
});

test("filesystem junction cannot redirect writes outside profile", async t => {
  const dir = await directory(t);
  const outside = await directory(t);
  try { await fs.symlink(outside, path.join(dir, "Photos"), "junction"); }
  catch (error) { if (error.code === "EPERM") return t.skip("Junction creation unavailable"); throw error; }
  await assert.rejects(downloadMedia(item, dir, { fetchImpl: async () => response() }), /Unsafe archive directory/);
  assert.deepEqual(await fs.readdir(outside), []);
});

test("network error messages and HTTP failures never expose signed media URLs", async t => {
  const dir = await directory(t);
  await assert.rejects(downloadMedia(item, dir, { fetchImpl: async () => { throw Error(URL); } }), { message: "Media network request failed" });
  await assert.rejects(downloadMedia(item, dir, { fetchImpl: async () => new Response(null, { status: 429 }) }), error => error.message === "Media request failed (HTTP 429)" && error.status === 429);
  const failedBody = new ReadableStream({ start(stream) { stream.error(Error(URL)); } });
  await assert.rejects(downloadMedia(item, dir, { fetchImpl: async () => new Response(failedBody, { headers: {"content-type":"image/jpeg"} }) }), { message: "Media stream or file commit failed" });
  const controller = new AbortController();
  controller.abort(Error(URL));
  await assert.rejects(downloadMedia(item, dir, { signal: controller.signal }), error => error.name === "AbortError" && !error.message.includes("secret"));
});
