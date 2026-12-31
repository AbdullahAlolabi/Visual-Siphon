"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { JobStore, runJob, summary } = require("../jobs.cjs");
const { downloadMedia } = require("../media.cjs");

const URL = "https://www.instagram.com/example/";

test("Visual Siphon uses its own state instead of the original bridge", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ig-state-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { resolveStateDirectory } = require("../jobs.cjs");
  assert.equal(resolveStateDirectory(root, "win32"), path.join(root, "VisualSiphonInstagram"));
  const packaged = path.join(root, "OpenIGDownload");
  await fs.mkdir(packaged, { recursive: true });
  assert.equal(resolveStateDirectory(root, "win32"), path.join(root, "VisualSiphonInstagram"));
  await fs.writeFile(path.join(packaged, "native-host.json"), "{}");
  assert.equal(resolveStateDirectory(root, "win32"), path.join(root, "VisualSiphonInstagram"));
  assert.equal(resolveStateDirectory(root, "linux"), path.join(root, "VisualSiphonInstagram"));
});

test("all sections deduplicate shared media, preserve empty sections and report complete coverage", async t => {
  const { store, job: unused } = await setup(t);
  store.cancel(unused.job_id);
  const queued = store.enqueue(URL, { scopes: ["all"] });
  const ids = { profile_picture: [1], stories: [], highlights: [2], reels: [3], posts: [3, 4] };
  const result = await runJob(store, store.get(queued.job_id), async (command, _job, args) => {
    if (command === "open") return { scopes: queued.scopes };
    if (command === "page") return { scope: args.scope, page: page(ids[args.scope].map(id => media(id))) };
    return {};
  }, { pageDelay: 0, download: async () => ({ bytes: 10, skipped: false }) });
  assert.equal(result.verified_complete, true);
  assert.equal(result.saved, 4);
  assert.equal(result.sections.posts.reused, 1);
  assert.equal(result.sections.stories.status, "empty");
  assert.deepEqual(result.scopes, ["profile_picture", "stories", "highlights", "reels", "posts"]);
});

test("inspection checks bounded pages without saving media or claiming a full download", async t => {
  const { store, job: unused } = await setup(t);
  store.cancel(unused.job_id);
  const queued = store.enqueue(URL, { scopes: ["reels", "stories"], mode: "inspect" });
  let pages = 0;
  const result = await runJob(store, store.get(queued.job_id), async (command, _job, args) => {
    if (command === "open") return { scopes: queued.scopes };
    if (command === "page") { pages++; return { scope: args.scope, page: page([media(pages)], "has-more") }; }
    return {};
  }, { download: () => assert.fail("inspection must not download media") });
  assert.equal(pages, 2);
  assert.equal(result.inspection_complete, true);
  assert.equal(result.verified_complete, false);
  assert.equal(result.saved, 0);
  assert.equal(result.sections.reels.has_more, true);
  assert.equal(result.sections.reels.status, "available");
  await assert.rejects(fs.stat(result.directory), { code: "ENOENT" });
});

test("old browser versions cannot silently substitute posts for the newly requested sections", async t => {
  const { store, job } = await setup(t);
  job.scopes = ["reels"];
  const result = await runJob(store, job, async command => {
    assert.notEqual(command, "page"); return {};
  });
  assert.equal(result.status, "paused");
  assert.match(result.error, /Reload the upgraded/);
});

test("inspection cannot be queued into an older worker that would treat it as a download", async t => {
  const { store, job } = await setup(t);
  store.cancel(job.job_id);
  const beat = { pid: process.pid, at: Date.now(), roundtrip_verified_at: Date.now(), version: "0.2.0" };
  await fs.writeFile(path.join(store.stateDir, "bridge.json"), JSON.stringify(beat));
  assert.throws(() => store.enqueueSupported(URL, { mode: "inspect", scopes: ["all"] }), /Reload the upgraded/);
  assert.equal(store.list().length, 1);
  beat.version = "0.3.1"; beat.scopes = ["posts", "reels", "stories", "highlights", "profile_picture"];
  await fs.writeFile(path.join(store.stateDir, "bridge.json"), JSON.stringify(beat));
  assert.equal(store.enqueueSupported(URL, { mode: "inspect", scopes: ["all"] }).mode, "inspect");
});

test("one unsupported section does not hide successful other sections or claim full completion", async t => {
  const { store, job } = await setup(t);
  job.scopes = ["stories", "reels"];
  const result = await runJob(store, job, async (command, _job, args) => {
    if (command === "open") return { scopes: job.scopes };
    if (command === "page") {
      if (args.scope === "stories") throw Error("Unsupported story response");
      return { scope: "reels", page: page([media(1)]) };
    }
    return {};
  }, { download: async () => ({ bytes: 10, skipped: false }) });
  assert.equal(result.status, "incomplete");
  assert.equal(result.sections.stories.status, "error");
  assert.equal(result.sections.reels.status, "complete");
  assert.equal(result.verified_complete, false);
  assert.equal(result.saved, 1);
  const resumed = store.resume(job.job_id);
  assert.deepEqual(resumed.scopes, ["stories", "reels"]);
});

test("a file committed at cancellation is counted before the cancellation check", async t => {
  const { store, job } = await setup(t);
  const result = await runJob(store, job, fixture([page([media(1), media(2)])]), {
    download: async () => { store.cancel(job.job_id); return { bytes: 10, skipped: false }; },
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.saved, 1);
  assert.equal(result.failed, 0);
});

test("readiness requires a recent live worker and a verified browser reply", async t => {
  const { store } = await setup(t);
  const filename = path.join(store.stateDir, "bridge.json");
  const now = Date.now();
  const current = { pid: process.pid, at: now, roundtrip_verified_at: now };
  for (const [heartbeat, expected] of [
    [{ pid: process.pid, at: now }, false],
    [current, true],
    [{ ...current, at: now - 30000, roundtrip_verified_at: now - 30000 }, false],
    [{ ...current, at: now + 60000 }, false],
    [{ ...current, roundtrip_verified_at: now + 60000 }, false],
    [{ ...current, pid: -1 }, false],
  ]) {
    await fs.writeFile(filename, JSON.stringify(heartbeat));
    assert.equal(store.readiness().browser_connected, expected);
  }
});
const JPEG = Buffer.from([0xff,0xd8,0xff,0xe0,0,0x10,0x4a,0x46,0x49,0x46,0,1,0xff,0xd9]);
const media = (pk, signature = "old") => ({ pk: String(pk), mediaType: "image", url: `https://scontent.cdninstagram.com/${pk}.jpg?signature=${signature}` });
const page = (items, cursor = null, postCount = items.length) => ({ items, postCount, pageInfo: { hasNextPage: cursor !== null, endCursor: cursor } });

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "igdownload-jobs-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new JobStore({ stateDir: path.join(root, "state"), archiveDir: path.join(root, "archive") });
  const queued = store.enqueue(URL);
  return { root, store, job: store.get(queued.job_id) };
}

function fixture(pages, events = []) {
  let index = 0;
  return async (command, job, args) => {
    events.push({ command, jobId: job.job_id, after: args?.after });
    if (command === "page") {
      assert.ok(index < pages.length, "unexpected additional page request");
      const result = pages[index++];
      if (result instanceof Error) throw result;
      return { page: result };
    }
    return { ok: true };
  };
}

test("job completes all pages, deduplicates stable media IDs and closes its owned tab", async t => {
  const { store, job } = await setup(t);
  const events = [], downloaded = [];
  const result = await runJob(store, job, fixture([
    page([media(1), media(2)], "page-two"),
    page([media(2, "refreshed"), media(3)], null),
  ], events), { pageDelay: 0, download: async item => { downloaded.push(item.pk); return { bytes: 12, skipped: false }; } });
  assert.equal(result.status, "complete");
  assert.equal(result.verified_complete, true);
  assert.equal(result.discovery_complete, true);
  assert.equal(result.pages, 2);
  assert.equal(result.discovered, 3);
  assert.equal(result.saved, 3);
  assert.equal(result.failed, 0);
  assert.equal(result.bytes, 36);
  assert.deepEqual(downloaded, ["1", "2", "3"]);
  assert.deepEqual(events.map(event => event.command), ["open", "page", "page", "close"]);
  assert.deepEqual(events.filter(event => event.command === "page").map(event => event.after), [null, "page-two"]);
  assert.equal(summary(store.get(job.job_id)).verified_complete, true);
});

test("repeated pagination cursor pauses rather than reporting a full export", async t => {
  const { store, job } = await setup(t);
  const result = await runJob(store, job, fixture([
    page([media(1)], "same-cursor"), page([media(2)], "same-cursor"),
  ]), { pageDelay: 0, download: async () => ({ bytes: 12, skipped: false }) });
  assert.equal(result.status, "paused");
  assert.equal(result.verified_complete, false);
  assert.equal(result.discovery_complete, false);
  assert.match(result.error, /repeated a cursor/);
  assert.equal(result.saved, 1);
});

test("a missing next-page cursor and absent pagination data cannot complete", async t => {
  for (const broken of [
    { ...page([media(1)]), pageInfo: { hasNextPage: true } },
    { ...page([media(1)]), pageInfo: {} },
  ]) {
    const { store, job } = await setup(t);
    const result = await runJob(store, job, fixture([broken]), { pageDelay: 0, download: async () => { throw Error("must not download malformed page"); } });
    assert.equal(result.status, "paused");
    assert.equal(result.verified_complete, false);
    assert.equal(result.saved, 0);
    assert.equal(result.discovery_complete, false);
  }
});

test("individual file failure marks a fully discovered timeline incomplete and preserves other successes", async t => {
  const { store, job } = await setup(t);
  const result = await runJob(store, job, fixture([page([media(1), media(2), media(3)])]), {
    pageDelay: 0,
    download: async item => { if (item.pk === "2") throw Error("Failed https://scontent.cdninstagram.com/private?token=secret"); return { bytes: 12, skipped: false }; },
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.discovery_complete, true);
  assert.equal(result.verified_complete, false);
  assert.equal(result.saved, 2);
  assert.equal(result.failed, 1);
  assert.equal(result.discovered, 3);
  assert.equal(result.failures[0].id, "2");
  assert.equal(result.failures[0].error.includes("secret"), false);
});

test("cancelling an active job preserves verified earlier files and stops before further media", async t => {
  const { store, job } = await setup(t);
  const seen = [];
  const result = await runJob(store, job, fixture([page([media(1), media(2), media(3)])]), {
    pageDelay: 0,
    download: async item => {
      seen.push(item.pk);
      if (item.pk === "2") { store.cancel(job.job_id); throw Error("cancelled"); }
      await fs.writeFile(path.join(job.directory, "first-media.bin"), "saved");
      return { bytes: 5, skipped: false };
    },
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.saved, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.verified_complete, false);
  assert.deepEqual(seen, ["1", "2"]);
  assert.equal(await fs.readFile(path.join(job.directory, "first-media.bin"), "utf8"), "saved");
});

test("resume re-enumerates fresh URLs and skips only files with verified receipts", async t => {
  const { store, job } = await setup(t);
  const fetched = [], seen = [];
  const actualDownload = (item, directory, options) => {
    seen.push(item.url);
    return downloadMedia(item, directory, { ...options, fetchImpl: async url => {
      fetched.push(url);
      if (url.includes("/2.jpg?signature=old")) return new Response(null, { status: 503 });
      return new Response(JPEG, { headers: { "content-type": "image/jpeg", "content-length": String(JPEG.length) } });
    } });
  };
  const first = await runJob(store, job, fixture([page([media(1), media(2)])]), { pageDelay: 0, download: actualDownload });
  assert.equal(first.status, "incomplete");
  assert.equal(first.saved, 1);
  assert.equal(first.failed, 1);
  const queued = store.resume(job.job_id);
  assert.notEqual(queued.job_id, job.job_id);
  assert.equal(queued.status, "queued");
  const events = [];
  const resumed = await runJob(store, store.get(queued.job_id), fixture([page([media(1, "fresh"), media(2, "fresh")])], events), { pageDelay: 0, download: actualDownload });
  assert.equal(resumed.status, "complete");
  assert.equal(resumed.verified_complete, true);
  assert.equal(resumed.saved, 1);
  assert.equal(resumed.skipped, 1);
  assert.equal(resumed.failed, 0);
  assert.deepEqual(events.filter(event => event.command === "page").map(event => event.after), [null]);
  assert.ok(seen.includes(media(1, "fresh").url));
  assert.equal(fetched.includes(media(1, "fresh").url), false);
  assert.ok(fetched.includes(media(2, "fresh").url));
  assert.equal((await fs.readdir(path.join(job.directory, "Photos"))).length, 2);
});

test("native disconnection pauses instead of completing or cancelling user intent", async t => {
  const { store, job } = await setup(t);
  const events = [];
  const result = await runJob(store, job, fixture([Error("Native browser bridge disconnected")], events), { pageDelay: 0 });
  assert.equal(result.status, "paused");
  assert.equal(result.verified_complete, false);
  assert.equal(result.discovery_complete, false);
  assert.match(result.error, /disconnected/);
  assert.equal(events.at(-1).command, "close");
});

test("external worker cancellation is a recoverable pause, not a user cancel", async t => {
  const { store, job } = await setup(t);
  const controller = new AbortController();
  controller.abort();
  const result = await runJob(store, job, fixture([]), { pageDelay: 0, signal: controller.signal });
  assert.equal(result.status, "paused");
  assert.equal(result.verified_complete, false);
});

test("hostile URLs cannot create jobs, and normal per-profile repeated calls coalesce", async t => {
  const { store, job } = await setup(t);
  for (const bad of ["https://evil.test/example/", "https://instagram.com/../other", "https://instagram.com/example/../../other", "https://instagram.com/p/123/", "https://instagram.com/con/", "https://user:pass@instagram.com/example/", "file:///C:/Windows"]) assert.throws(() => store.enqueue(bad));
  assert.equal(store.list().length, 1);
  const duplicate = store.enqueue("https://instagram.com/EXAMPLE/?igsh=share");
  assert.equal(duplicate.job_id, job.job_id);
  const other = store.enqueue("https://instagram.com/another/");
  assert.notEqual(other.job_id, job.job_id);
  assert.equal(store.list().length, 2);
});

test("queued cancellation is immediate and resuming it creates clean counters", async t => {
  const { store, job } = await setup(t);
  const cancelled = store.cancel(job.job_id);
  assert.equal(cancelled.status, "cancelled");
  const resumed = store.resume(job.job_id);
  assert.equal(resumed.status, "queued");
  assert.notEqual(resumed.job_id, job.job_id);
  assert.equal(resumed.saved, 0);
  assert.equal(resumed.failed, 0);
});

test("empty explicit final timeline completes, but nonempty posts without recognized media pause", async t => {
  const first = await setup(t);
  const empty = await runJob(first.store, first.job, fixture([page([])]), { pageDelay: 0 });
  assert.equal(empty.status, "complete");
  assert.equal(empty.verified_complete, true);
  const second = await setup(t);
  const missing = await runJob(second.store, second.job, fixture([page([], null, 1)]), { pageDelay: 0 });
  assert.equal(missing.status, "paused");
  assert.equal(missing.verified_complete, false);
});

test("an orphaned worker status is exposed as paused and never verified complete", async t => {
  const { job } = await setup(t);
  const result = summary({ ...job, status: "downloading", pid: -1 });
  assert.equal(result.status, "paused");
  assert.equal(result.pid, undefined);
  assert.equal(result.verified_complete, false);
});


test("full profile photos follows every page, preserves order and excludes videos", async t => {
  const {store, job: unused} = await setup(t);
  store.cancel(unused.job_id);
  const queued = store.enqueue(URL, {scopes:["posts"], photosOnly:true, maxPhotos:null});
  const visited = [];
  const result = await runJob(store, store.get(queued.job_id), async (command, _job, args) => {
    if (command === "open") return {scopes:["posts"]};
    if (command === "page") {
      visited.push(args.after ?? null);
      return {scope:"posts", page: args.after ? page([media(4)]) : page([media(1), {...media(2),mediaType:"video"},media(3)],"next")};
    }
    return {};
  }, {pageDelay:0, download:async item=>({bytes:10, skipped:false, filename:"Photos/"+item.pk+".jpg", sha256:"test"})});
  assert.equal(result.verified_complete,true);
  assert.equal(result.saved,3);
  assert.deepEqual(visited,[null,"next"]);
  assert.deepEqual(result.ordered_files.map(x=>x.filename),["Photos/1.jpg","Photos/3.jpg","Photos/4.jpg"]);
  assert.equal(result.limit_reached,false);
  assert.equal(result.coverage,"full_profile_photos");
});


test("Windows journal sharing violation retries without losing the previous state", async t => {
  const nativeFs = require("node:fs");
  const {atomicJson} = require("../jobs.cjs");
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"siphon-atomic-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=path.join(root,"journal.json");
  atomicJson(file,{count:1});
  const oldRename=nativeFs.renameSync;
  let attempts=0;
  nativeFs.renameSync=function(...args){
    if (++attempts===1) {
      assert.deepEqual(JSON.parse(nativeFs.readFileSync(file,"utf8")),{count:1});
      throw Object.assign(new Error("sharing violation"),{code:"EPERM"});
    }
    return oldRename.apply(this,args);
  };
  try { atomicJson(file,{count:2}); }
  finally { nativeFs.renameSync=oldRename; }
  assert.equal(attempts,2);
  assert.deepEqual(JSON.parse(await fs.readFile(file,"utf8")),{count:2});
});
