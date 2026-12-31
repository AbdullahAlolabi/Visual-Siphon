"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { normalizeProfileUrl, downloadMedia } = require("./media.cjs");

// Independent Visual Siphon state; never shares the original downloader queue.
function resolveStateDirectory(localAppData) { return path.join(localAppData, "VisualSiphonInstagram"); }
const STATE = resolveStateDirectory(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"));
const ARCHIVE = path.join(os.homedir(), "Downloads", "Visual Siphon Instagram");
const ACTIVE = new Set(["opening", "discovering", "downloading", "retrying"]);
const TERMINAL = new Set(["complete", "incomplete", "paused", "cancelled"]);
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCOPES = ["profile_picture", "stories", "highlights", "reels", "posts"];
function normalizeScopes(value = ["posts"]) {
  if (!Array.isArray(value) || !value.length || value.length > 5 || value.some(scope => typeof scope !== "string" || ![...SCOPES, "all"].includes(scope))) throw Error("Choose posts, reels, stories, highlights, profile_picture, or all");
  return value.includes("all") ? [...SCOPES] : SCOPES.filter(scope => value.includes(scope));
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function ensureDirectory(dir) {
  const resolved = path.resolve(dir);
  let current = path.parse(resolved).root;
  for (const part of resolved.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) { try { fs.mkdirSync(current); } catch(error) { if(error.code !== "EEXIST") throw error; } }
    const st = fs.lstatSync(current);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("Unsafe archive/state directory");
  }
  return resolved;
}
function atomicJson(file, value) {
  if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink())) throw new Error("Unsafe state file");
  const temporary = file + "." + crypto.randomUUID() + ".tmp";
  const fd = fs.openSync(temporary, "wx", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  // On Windows a concurrent reader or antivirus can briefly hold the target.
  // Retry only transient sharing failures; never remove the previous journal.
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(temporary, file); break; }
    catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 11) {
        try { fs.unlinkSync(temporary); } catch {}
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(20 * (attempt + 1), 200));
    }
  }
}
function readJson(file) {
  if (!fs.existsSync(file)) return null;
  if (fs.lstatSync(file).isSymbolicLink() || !fs.lstatSync(file).isFile()) throw new Error("Unsafe state file");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function safeError(error) {
  return String(error?.message || error || "Operation failed")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL redacted]")
    .slice(0, 350);
}
function summary(job) {
  const result = { ...job };
  delete result.pid;
  if (ACTIVE.has(job.status) && !alive(job.pid)) {
    result.status = "paused";
    result.error = "Browser bridge disconnected; resume this download to continue.";
  }
  result.verified_complete = job.mode !== "inspect" && result.status === "complete" && result.discovery_complete && result.failed === 0 && result.saved + result.skipped === result.discovered;
  return result;
}

class JobStore {
  constructor({ stateDir = STATE, archiveDir = ARCHIVE } = {}) {
    this.stateDir = ensureDirectory(stateDir);
    this.jobsDir = ensureDirectory(path.join(this.stateDir, "jobs"));
    this.archiveDir = path.resolve(archiveDir);
  }
  file(id) { if (!ID.test(id || "")) throw new Error("Invalid download job ID"); return path.join(this.jobsDir, id + ".json"); }
  control(id) { return this.file(id) + ".cancel"; }
  get(id) { const job = readJson(this.file(id)); if (!job) throw new Error("Download job not found"); return job; }
  save(job) { job.updated_at = new Date().toISOString(); atomicJson(this.file(job.job_id), job); }
  list() { return fs.readdirSync(this.jobsDir).filter(name => ID.test(name.slice(0, -5)) && name.endsWith(".json")).map(name => readJson(path.join(this.jobsDir, name))).sort((a,b) => a.created_at.localeCompare(b.created_at)); }
  enqueueSupported(profileUrl, options = {}) {
    const scopes = normalizeScopes(options.scopes || ["all"]);
    const bridge = this.readiness();
    if (!bridge.browser_connected) {
      throw Error(bridge.instruction);
    }
    if (bridge.worker_version !== "0.3.1" || scopes.some(scope => !bridge.available_scopes.includes(scope))) {
      throw Error("Reload the upgraded Visual Siphon Instagram extension and wait for the current native bridge before starting this operation");
    }
    return this.enqueue(profileUrl, { ...options, scopes });
  }
  enqueue(profileUrl, { scopes = ["posts"], mode = "download", photosOnly = false, maxPhotos = null } = {}) {
    const profile = normalizeProfileUrl(profileUrl);
    scopes = normalizeScopes(scopes);
    if (!["download", "inspect"].includes(mode)) throw Error("Invalid profile operation");
    if (photosOnly && (mode !== "download" || scopes.length !== 1 || scopes[0] !== "posts")) throw Error("Photos-only requires a posts download job");
    if (photosOnly && maxPhotos !== null && (!Number.isSafeInteger(maxPhotos) || maxPhotos < 1 || maxPhotos > 200)) throw Error("Photos-only limit must be 1 to 200 images or null for all");
    // Duplicate calls are coalesced when visible. A simultaneous enqueue can
    // produce two jobs, but the OS-owned worker singleton executes them serially
    // and verified media receipts make both idempotent.
      const existing = this.list().find(j => j.username === profile.username && (j.status === "queued" || ACTIVE.has(j.status) && alive(j.pid)));
      if (existing) {
        if ((existing.mode || "download") !== mode || JSON.stringify(existing.scopes || ["posts"]) !== JSON.stringify(scopes) || Boolean(existing.photos_only) !== Boolean(photosOnly) || (photosOnly && existing.max_photos !== maxPhotos)) throw Error("This profile already has an active job with different selection; cancel it before changing scope");
        return summary(existing);
      }
      const job = {
        job_id: crypto.randomUUID(), ...profile, status: "queued", created_at: new Date().toISOString(),
        mode, scopes, photos_only: photosOnly, max_photos: photosOnly ? maxPhotos : null, sections: {}, section_errors: [],
        coverage: scopes.length === 1 && scopes[0] === "posts" ? "profile_posts" : "profile_media",
        coverage_description: `Requested accessible media: ${scopes.join(", ")}. Stories are currently available stories; expired or inaccessible content is not included.`,
        directory: path.join(this.archiveDir, profile.username), pages: 0, posts: 0, discovered: 0,
        saved: 0, skipped: 0, failed: 0, bytes: 0, discovery_complete: false, failures: [], ordered_files: [],
      };
      if (photosOnly) { job.coverage = maxPhotos === null ? "full_profile_photos" : "bounded_profile_photos"; job.coverage_description = maxPhotos === null ? "All accessible still images from profile Posts; video, Reels and Stories excluded before download." : "Up to " + maxPhotos + " still images from accessible profile Posts; video, Reels and Stories excluded before download."; }
      this.save(job); return summary(job);
  }
  cancel(id) {
    const job = this.get(id);
    if (TERMINAL.has(summary(job).status)) return summary(job);
    // A separate marker avoids racing the worker's atomic progress writes.
    const marker = this.control(id);
    try { fs.writeFileSync(marker, "cancel", { flag: "wx", mode: 0o600 }); }
    catch(error) { if(error.code !== "EEXIST" || fs.lstatSync(marker).isSymbolicLink() || !fs.lstatSync(marker).isFile()) throw error; }
    if (job.status === "queued") { job.status = "cancelled"; this.save(job); }
    return { ...summary(job), cancellation_requested: true };
  }
  resume(id) {
    const job = this.get(id);
    if (ACTIVE.has(job.status) && alive(job.pid) || job.status === "queued") return summary(job);
    return this.enqueue(job.url, { scopes: job.scopes || ["posts"], mode: job.mode || "download", photosOnly: Boolean(job.photos_only), maxPhotos: job.max_photos ?? null });
  }
  readiness() {
    const heartbeat = readJson(path.join(this.stateDir, "bridge.json"));
    const now = Date.now();
    const connected = Boolean(heartbeat && alive(heartbeat.pid) &&
      Number.isSafeInteger(heartbeat.at) && heartbeat.at <= now && now - heartbeat.at < 20000 &&
      Number.isSafeInteger(heartbeat.roundtrip_verified_at) && heartbeat.roundtrip_verified_at > 0 &&
      heartbeat.roundtrip_verified_at <= heartbeat.at);
    const installed = Boolean(readJson(path.join(this.stateDir, "native-host.json")));
    const upgrade = connected && (heartbeat.version !== "0.3.1" || SCOPES.some(scope => !heartbeat.scopes?.includes(scope)));
    return { state_directory: this.stateDir, native_host_configured: installed, browser_connected: connected, roundtrip_verified: connected, instagram_authenticated: null,
      archive_directory: this.archiveDir, coverage: "profile_media", worker_version: connected ? heartbeat.version || null : null,
      available_scopes: connected ? heartbeat.scopes || ["posts"] : [], upgrade_required: upgrade, setup_required: !installed || !connected || upgrade,
      instruction: upgrade ? "The connected worker lacks current capabilities. Activate the updated extension source once, then recheck readiness." : connected ? "Bridge ready. No extension reload or native-host registration is needed. Execute only the owner's currently authorized operation; never automatically resume an old download." : installed ? "Browser disconnected. Keep a normal Chrome browsing window open in the profile containing Visual Siphon Instagram; the profile chooser alone is insufficient. Recheck readiness and diagnose current native diagnostics if still disconnected. Disconnection alone is not evidence that reload or re-registration is needed." : "Native-host manifest missing. Diagnose installation and register the exact installed extension ID if necessary. Extension reload is only needed when activating changed extension source." };
  }
}

function validatePage(page) {
  if (!page || !Array.isArray(page.items) || page.items.length > 2000 || !Number.isSafeInteger(page.postCount) || page.postCount < 0 || page.postCount > 1000 || typeof page.pageInfo?.hasNextPage !== "boolean") throw new Error("Unsupported profile page; completeness could not be verified");
  if (page.pageInfo.hasNextPage && (typeof page.pageInfo.endCursor !== "string" || !page.pageInfo.endCursor || page.pageInfo.endCursor.length > 8192)) throw new Error("Incomplete pagination: next cursor is missing or invalid");
  if (page.postCount > 0 && page.items.length === 0) throw new Error("Profile posts contain no recognized downloadable media");
  for (const item of page.items) {
    if (!item || !/^\d+(?:_\d+)?$/.test(String(item.pk)) || !["image","photo","video"].includes(item.mediaType) || typeof item.url !== "string") throw new Error("Unrecognized profile media; export is incomplete");
  }
}
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new Error("Download cancelled")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, {once:true});
  });
}

async function runJob(store, job, request, { download = downloadMedia, pageDelay = 1200, signal } = {}) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const cancelTimer = setInterval(() => { if (fs.existsSync(store.control(job.job_id))) controller.abort(); }, 250);
  const check = () => { if (controller.signal.aborted || fs.existsSync(store.control(job.job_id))) throw new Error("Download cancelled or browser disconnected"); };
  const seen = new Set();
  const scopes = normalizeScopes(job.scopes || ["posts"]);
  const inspect = job.mode === "inspect";
  const photosOnly = job.photos_only === true;
  const maxPhotos = photosOnly ? job.max_photos : null;
  job.sections ||= {}; job.section_errors ||= [];
  job.pid = process.pid; job.status = "opening"; store.save(job);
  try {
    check();
    const canonical = normalizeProfileUrl(job.url);
    if (canonical.username !== job.username || path.resolve(job.directory) !== path.join(store.archiveDir, canonical.username)) throw new Error("Stored download destination does not match the profile archive");
    if (!inspect) { ensureDirectory(store.archiveDir); ensureDirectory(job.directory); }
    const opened = await request("open", job);
    if (scopes.some(scope => scope !== "posts" && !opened.scopes?.includes(scope))) throw Error("Reload the upgraded Visual Siphon Instagram extension to enable the requested sections");
    for (const scope of scopes) {
      check();
      job.current_scope = scope;
      const section = job.sections[scope] = { status: "discovering", pages: 0, items: 0, saved: 0, skipped: 0, reused: 0, failed: 0 };
      let after = null;
      const cursors = new Set(), sectionSeen = new Set();
      try {
        do {
          check(); job.status = "discovering"; store.save(job);
          let response;
          for (let attempt = 0; ; attempt++) {
            try { response = await request("page", job, { after, scope }); break; }
            catch(error) {
              if (attempt >= 2 || !/429|temporarily limiting|rate.limit|5\d\d|timed? ?out/i.test(error.message)) throw error;
              job.status = "retrying"; job.error = "Instagram temporarily limited the request; retrying with backoff."; store.save(job);
              await delay(15000 * (attempt + 1), controller.signal); check();
            }
          }
          check();
          if (scope !== "posts" && response.scope !== scope) throw Error("The browser returned a different media section; reload the upgraded extension");
          const page = response.page; validatePage(page);
          const next = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
          if (next && (next === after || cursors.has(next))) throw new Error("Incomplete pagination: Instagram repeated a cursor");
          if (next) cursors.add(next);
          job.pages++; section.pages++;
          if (scope === "posts") job.posts += page.postCount;
          job.status = inspect ? "discovering" : "downloading"; delete job.error;
          for (const item of page.items) {
            check();
            if (photosOnly && !["image", "photo"].includes(item.mediaType)) { section.excluded_videos = (section.excluded_videos || 0) + 1; continue; }
            if (photosOnly && maxPhotos !== null && job.discovered >= maxPhotos) break;
            const key = String(item.pk);
            if (sectionSeen.has(key)) continue;
            sectionSeen.add(key); section.items++;
            if (seen.has(key)) { section.reused++; continue; }
            seen.add(key); job.discovered++; store.save(job);
            if (inspect) continue;
            try {
              let result;
              for (let attempt = 0; ; attempt++) {
                try { result = await download(item, job.directory, { signal: controller.signal }); break; }
                catch(error) {
                  if (attempt >= 2 || !/HTTP (429|5\d\d)|network request failed|timed out/i.test(error.message)) throw error;
                  await delay(5000 * (attempt + 1), controller.signal); check();
                }
              }
              // Commit accounting before observing cancellation: the downloader
              // may have atomically published the final file just before cancel.
              const counter = result.skipped ? "skipped" : "saved";
              job[counter]++; section[counter]++; job.bytes += result.bytes; if (result.filename) (job.ordered_files ||= []).push({filename: result.filename, sha256: result.sha256});
            } catch(error) {
              check(); job.failed++; section.failed++;
              if (job.failures.length < 100) job.failures.push({ id: key, scope, error: safeError(error) });
            }
            store.save(job); check();
          }
          const limitReached = photosOnly && maxPhotos !== null && job.discovered >= maxPhotos;
          after = limitReached ? null : next; section.has_more = Boolean(after); job.next_cursor_available = Boolean(after); if (photosOnly) job.limit_reached = limitReached; store.save(job);
          if (inspect) break;
          if (after) await delay(pageDelay, controller.signal);
        } while (after);
        section.status = inspect ? (section.items ? "available" : section.has_more ? "available" : "empty") : section.failed ? "incomplete" : section.items ? "complete" : "empty";
      } catch(error) {
        section.status = "error"; section.error = safeError(error);
        job.section_errors.push({ scope, error: section.error }); store.save(job);
        check();
        if (scopes.length === 1 || /disconnected|login|challenge|checkpoint|429|temporarily limiting|rate.limit/i.test(error.message)) throw error;
      }
      store.save(job);
    }
    check();
    job.discovery_complete = !inspect && job.section_errors.length === 0;
    if (inspect) job.inspection_complete = job.section_errors.length === 0;
    job.status = job.failed || job.section_errors.length ? "incomplete" : "complete";
  } catch(error) {
    job.status = fs.existsSync(store.control(job.job_id)) ? "cancelled" : "paused";
    job.error = safeError(error);
  } finally {
    clearInterval(cancelTimer); signal?.removeEventListener("abort", onAbort);
    job.finished_at = new Date().toISOString(); store.save(job);
    try { await request("close", job); } catch { /* Browser may already be closed. */ }
  }
  return summary(job);
}

module.exports = { SCOPES, normalizeScopes, JobStore, runJob, validatePage, summary, STATE, ARCHIVE, resolveStateDirectory, atomicJson, readJson, alive, safeError };
