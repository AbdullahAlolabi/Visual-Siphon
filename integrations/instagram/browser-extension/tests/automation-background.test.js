"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createController, HOST, ALARM } = require("../src/automation-background.js");

function event() {
  const listeners = new Set();
  return { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn),
    emit: (...args) => { for (const fn of [...listeners]) fn(...args); } };
}

function fixture() {
  const tabs = new Map([[7, { id: 7, url: "https://www.instagram.com/owner_tab/", status: "complete" }]]);
  const storage = {};
  const created = [], removed = [], messages = [], ports = [], alarms = [];
  let nextId = 100;
  const chrome = {
    runtime: { id: "ours", onStartup: event(), onInstalled: event(), connectNative(name) {
      assert.equal(name, HOST);
      const port = { onMessage: event(), onDisconnect: event(), sent: [], postMessage(value) { this.sent.push(value); } };
      ports.push(port); return port;
    } },
    storage: { session: { async get(key) { return { [key]: storage[key] }; }, async set(values) { Object.assign(storage, values); }, async remove(key) { delete storage[key]; } } },
    alarms: { onAlarm: event(), async create(name, options) { alarms.push({ name, options }); } },
    tabs: { onUpdated: event(), onRemoved: event(),
      async create(options) { created.push(options); const tab = { id: nextId++, status: "complete", ...options }; tabs.set(tab.id, tab); return tab; },
      async get(id) { if (!tabs.has(id)) throw new Error("missing tab"); return tabs.get(id); },
      async update(id, options) { Object.assign(tabs.get(id), options); return tabs.get(id); },
      async remove(id) { removed.push(id); tabs.delete(id); this.onRemoved.emit(id); },
      async sendMessage(id, message, options) { messages.push({ id, message, options }); return { ok: true, page: { items: [], postCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, account: { username: message.username } } }; },
    },
  };
  return { chrome, tabs, created, removed, messages, ports, alarms, controller: createController(chrome) };
}

const request = (command, extra = {}) => ({ id: `req-${command}`, command, jobId: "job-1", username: "example", ...extra });
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("job creates one inactive owned tab, fetches one page and never closes owner tabs", async () => {
  const f = fixture();
  await f.controller.execute(request("open"));
  assert.deepEqual(f.created, [{ url: "https://www.instagram.com/example/", active: false }]);
  assert.equal((await f.controller.execute(request("open"))).reused, true);
  assert.equal(f.created.length, 1);
  const response = await f.controller.execute(request("page", { after: "next" }));
  assert.equal(response.page.postCount, 0);
  assert.deepEqual(f.messages[0], { id: 100, message: { type: "visual-siphon-instagram:automation-page", username: "example", after: "next" }, options: { frameId: 0 } });
  assert.equal((await f.controller.execute(request("close"))).closed, true);
  assert.deepEqual(f.removed, [100]);
  assert.ok(f.tabs.has(7));
});

test("collection requests reuse the owned profile tab without touching other tabs", async () => {
  const f = fixture();
  const opened = await f.controller.execute(request("open"));
  assert.ok(opened.scopes.includes("highlights"));
  await f.controller.execute(request("page", { scope: "reels" }));
  assert.equal(f.tabs.get(100).url, "https://www.instagram.com/example/");
  assert.equal(f.messages.at(-1).message.scope, "reels");
  await f.controller.execute(request("page", { scope: "stories" }));
  assert.equal(f.tabs.get(100).url, "https://www.instagram.com/example/");
  assert.equal(f.tabs.get(7).url, "https://www.instagram.com/owner_tab/");
  await assert.rejects(f.controller.execute(request("page", { scope: "arbitrary" })), { code: "INVALID_REQUEST" });
});

test("jobs and profile routes are isolated; navigation preserves the user's tab", async () => {
  const f = fixture();
  await assert.rejects(f.controller.execute(request("page")), { code: "AUTOMATION_JOB_NOT_OPEN" });
  await f.controller.execute(request("open"));
  await assert.rejects(f.controller.execute(request("open", { jobId: "job-2" })), { code: "AUTOMATION_BUSY" });
  await assert.rejects(f.controller.execute(request("page", { username: "different" })), { code: "JOB_PROFILE_MISMATCH" });
  f.tabs.get(100).url = "https://www.instagram.com/different/";
  await assert.rejects(f.controller.execute(request("page")), { code: "PROFILE_ROUTE_CHANGED" });
  assert.equal((await f.controller.execute(request("close"))).preserved, true);
  assert.ok(f.tabs.has(100));
  assert.deepEqual(f.messages, []);
});

test("a background-only browser retains its created window so cleanup cannot unload the profile", async () => {
  const f = fixture();
  const createTab = f.chrome.tabs.create;
  const windows = [];
  f.chrome.tabs.create = async () => { throw new Error("No current window"); };
  f.chrome.windows = { async create(options) {
    windows.push(options);
    return { tabs: [await createTab({ url: options.url })] };
  } };
  await f.controller.execute(request("open"));
  assert.deepEqual(windows, [{ url: "https://www.instagram.com/example/", type: "normal", focused: false }]);
  await f.controller.execute(request("page"));
  const restarted = createController(f.chrome);
  assert.deepEqual(await restarted.execute(request("close")), { closed: false, preserved: true, reason: "BROWSER_WINDOW_REQUIRED" });
  assert.deepEqual(f.removed, []);
  assert.ok(f.tabs.has(100));
  assert.ok(f.tabs.has(7));
  f.chrome.tabs.create = createTab;
  await restarted.execute(request("open", { jobId: "job-2" }));
  await restarted.execute(request("close", { jobId: "job-2" }));
  assert.deepEqual(f.removed, [101]);
  assert.ok(f.tabs.has(100));
});

test("other tab creation errors do not open extra browser windows", async () => {
  const f = fixture();
  f.chrome.tabs.create = async () => { throw new Error("Tab creation denied"); };
  f.chrome.windows = { create() { assert.fail("must preserve the original error"); } };
  await assert.rejects(f.controller.execute(request("open")), /Tab creation denied/);
});

test("worker restart reuses owned state, closed tab is recreated, login is explicit", async () => {
  const f = fixture();
  await f.controller.execute(request("open"));
  const restarted = createController(f.chrome);
  assert.equal((await restarted.execute(request("open"))).reused, true);
  f.tabs.delete(100);
  assert.equal((await restarted.execute(request("open"))).reused, false);
  assert.equal(f.created.length, 2);
  f.tabs.get(101).url = "https://www.instagram.com/accounts/login/";
  await assert.rejects(restarted.execute(request("page")), { code: "INSTAGRAM_LOGIN_REQUIRED" });
});

test("native connection is singular, replies correlate IDs and disconnect cleans only owned tab", async () => {
  const f = fixture();
  f.controller.start();
  f.chrome.runtime.onStartup.emit();
  f.chrome.alarms.onAlarm.emit({ name: ALARM });
  assert.equal(f.ports.length, 1);
  assert.deepEqual(f.alarms[0], { name: ALARM, options: { periodInMinutes: 1 } });
  f.ports[0].onMessage.emit(request("open"));
  await flush();
  assert.equal(f.ports[0].sent[0].id, "req-open");
  assert.equal(f.ports[0].sent[0].ok, true);
  f.ports[0].onDisconnect.emit();
  await flush();
  assert.deepEqual(f.removed, [100]);
  assert.ok(f.tabs.has(7));
  f.chrome.alarms.onAlarm.emit({ name: ALARM });
  assert.equal(f.ports.length, 2);
  f.ports[1].onMessage.emit({ id: "bad", command: "evaluate", jobId: "job-1" });
  await flush();
  assert.deepEqual(f.ports[1].sent[0], { id: "bad", ok: false, code: "INVALID_REQUEST", error: "Invalid automation command." });
});

test("invalid commands and malformed profile input have no tab side effects", async () => {
  const f = fixture();
  for (const message of [request("execute"), request("open", { username: "../other" }), request("open", { jobId: "../../job" }), request("page", { after: {} })]) {
    await assert.rejects(f.controller.execute(message), { code: "INVALID_REQUEST" });
  }
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.removed, []);
});

test("native connection diagnostics preserve Chrome errors while redacting URLs", async () => {
  const f = fixture();
  const errors = [];
  const controller = createController(f.chrome, globalThis, { error: (...args) => errors.push(args) });
  controller.connect();
  f.chrome.runtime.lastError = { message: "Specified native messaging host not found." };
  f.ports[0].onDisconnect.emit();
  delete f.chrome.runtime.lastError;
  await flush();
  assert.deepEqual(errors[0], ["Visual Siphon Instagram native bridge:", "Specified native messaging host not found."]);

  f.chrome.runtime.connectNative = () => { throw new Error("Access denied for chrome-extension://private-id/ at https://example.com/?token=secret"); };
  controller.connect();
  assert.deepEqual(errors[1], ["Visual Siphon Instagram native bridge:", "Access denied for [URL] at [URL]"]);
  assert.doesNotMatch(JSON.stringify(errors), /private-id|token=secret/);
  assert.deepEqual(f.created, []);
});
