#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");
const { JobStore, STATE, atomicJson, readJson } = require("./jobs.cjs");

function diagnostic(stage, details = {}) {
  try { atomicJson(path.join(STATE, "native-diagnostic.json"), { at: Date.now(), pid: process.pid, parent_pid: process.ppid, stage, ...details }); } catch { /* Diagnostics must not alter the native protocol. */ }
}

// No listener/HTTP port and no browser credentials. Chrome owns this stdio channel.
class NativeChannel {
  constructor(input, output) {
    this.input = input; this.output = output; this.buffer = Buffer.alloc(0); this.pending = new Map(); this.closed = false;
    this.controller = new AbortController();
    input.on("data", chunk => this.receive(chunk));
    input.on("end", () => this.close()); input.on("error", () => this.close());
    input.on("close", () => this.close());
    output.on("error", () => this.close());
    output.on("close", () => this.close());
  }
  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (!length || length > 2 * 1024 * 1024) { this.close(); return; }
      if (this.buffer.length < length + 4) return;
      let value;
      try { value = JSON.parse(this.buffer.subarray(4, length + 4).toString("utf8")); }
      catch { this.close(); return; }
      this.buffer = this.buffer.subarray(length + 4);
      if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.id !== "string") { this.close(); return; }
      const pending = this.pending.get(value.id);
      if (!pending) continue;
      this.pending.delete(value.id); clearTimeout(pending.timeout);
      if (value.ok === true) pending.resolve(value);
      else pending.reject(new Error(typeof value.error === "string" ? value.error.slice(0,350) : "Browser request failed"));
    }
  }
  request(command, job, extra = {}) {
    if (this.closed) return Promise.reject(new Error("Browser bridge disconnected"));
    const id = crypto.randomUUID();
    const payload = Buffer.from(JSON.stringify({ id, command, jobId: job.job_id, username: job.username, ...extra }));
    const frame = Buffer.alloc(payload.length + 4); frame.writeUInt32LE(payload.length, 0); payload.copy(frame, 4);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error("Browser request timed out")); }, command === "close" ? 5000 : 90000);
      this.pending.set(id, { resolve, reject, timeout });
      this.output.write(frame);
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true; this.controller.abort();
    for (const pending of this.pending.values()) { clearTimeout(pending.timeout); pending.reject(new Error("Browser bridge disconnected")); }
    this.pending.clear();
    this.input.destroy(); this.output.end();
  }
}

async function main() {
  diagnostic("starting");
  const manifest = readJson(path.join(STATE, "native-host.json"));
  if (!manifest || !manifest.allowed_origins?.includes(process.argv[2])) throw new Error("Native host caller is not registered");
  const store = new JobStore();
  // An OS-owned named pipe provides crash-safe exclusion without stale-file
  // stealing races. It accepts no commands or data and exposes no TCP port.
  if (process.platform !== "win32") throw new Error("Native setup currently supports Windows only");
  const pipe = "\\\\.\\pipe\\open-igdownload-" + crypto.createHash("sha256").update(STATE.toLowerCase()).digest("hex").slice(0,24);
  const singleton = net.createServer(socket => socket.destroy());
  await new Promise((resolve,reject) => { singleton.once("error",reject); singleton.listen(pipe,resolve); });
  const channel = new NativeChannel(process.stdin, process.stdout);
  let verifiedAt = 0;
  let scopes = ["posts"];
  const beat = () => atomicJson(path.join(STATE, "bridge.json"), { pid: process.pid, at: Date.now(), version: "0.3.1", scopes, roundtrip_verified_at: verifiedAt });
  let heartbeat;
  const shutdown = () => channel.close(); process.once("SIGTERM", shutdown); process.once("SIGINT", shutdown);
  try {
    // A fresh, unowned job ID makes close a no-op in the existing extension
    // protocol. Require its reply before reporting a working connection.
    const probe = await channel.request("close", { job_id: crypto.randomUUID(), username: "bridge_health" });
    if (probe.closed !== false) throw new Error("Browser bridge handshake failed");
    if (Array.isArray(probe.scopes)) scopes = probe.scopes.filter(scope => require("./jobs.cjs").SCOPES.includes(scope));
    verifiedAt = Date.now();
    diagnostic("connected", { roundtrip_verified_at: verifiedAt });
    beat(); heartbeat = setInterval(() => { try { beat(); } catch { channel.close(); } }, 5000);
    const { runJob } = require("./jobs.cjs");
    while (!channel.closed) {
      const queued = store.list().find(job => job.status === "queued");
      if (queued) await runJob(store, queued, (...args) => channel.request(...args), { signal: channel.controller.signal });
      else await new Promise(resolve => { const timer = setTimeout(done, 1000); function done() { clearTimeout(timer); channel.controller.signal.removeEventListener("abort", done); resolve(); } channel.controller.signal.addEventListener("abort", done, {once:true}); });
    }
  } finally {
    diagnostic("closed");
    clearInterval(heartbeat); singleton.close(); channel.close();
    try { if (readJson(path.join(STATE,"bridge.json"))?.pid === process.pid) atomicJson(path.join(STATE,"bridge.json"), {pid:process.pid,at:0}); } catch { /* Already shut down; keep stale heartbeat conservative. */ }
  }
}

if (require.main === module) main().catch(error => { diagnostic("startup_failed", { code: /^[A-Z0-9_]+$/.test(error.code || "") ? error.code : "STARTUP_ERROR", message: String(error.message || "").replace(/https?:\/\/[^\s]+/gi,"[URL]").slice(0,200) }); process.stderr.write("Visual Siphon Instagram native bridge could not start. Check setup and bridge ownership.\n"); process.exitCode = 1; });
module.exports = { NativeChannel };
