(function initializeAutomationBackground(global) {
  "use strict";

  const HOST = "org.visualsiphon.instagram";
  const ALARM = "visual-siphon-instagram:automation-reconnect";
  const JOB_KEY = "visualSiphonInstagramAutomationJob";
  const SCOPES = ["posts", "reels", "stories", "highlights", "profile_picture"];

  function failure(code, message) {
    return Object.assign(new Error(message), { code });
  }

  function createController(chrome, timers = global, logger = global.console) {
    let port = null;
    let queue = Promise.resolve();
    let active = null;
    let restored = false;

    function reportConnectionError(error) {
      if (!error) return;
      const message = String(error.message || error)
        .replace(/(?:https?|chrome-extension):\/\/[^\s]+/gi, "[URL]")
        .slice(0, 600);
      logger?.error("Visual Siphon Instagram native bridge:", message);
    }

    async function restore() {
      if (restored) return;
      const stored = await chrome.storage.session.get(JOB_KEY);
      active = stored[JOB_KEY] || null;
      restored = true;
    }

    async function persist(value) {
      active = value;
      if (value) await chrome.storage.session.set({ [JOB_KEY]: value });
      else await chrome.storage.session.remove(JOB_KEY);
    }

    function validateRequest(message) {
      if (!message || typeof message.id !== "string" || !/^[a-z0-9._:-]{1,128}$/i.test(message.id) ||
          !["open", "page", "close"].includes(message.command) ||
          typeof message.jobId !== "string" || !/^[a-z0-9_-]{1,128}$/i.test(message.jobId)) {
        throw failure("INVALID_REQUEST", "Invalid automation command.");
      }
      if (message.command !== "close" && (typeof message.username !== "string" ||
          !/^[a-z0-9._]{1,30}$/i.test(message.username) || message.username.includes("..") || message.username === ".")) {
        throw failure("INVALID_REQUEST", "Invalid Instagram profile name.");
      }
      if (message.command === "page" && message.after != null &&
          (typeof message.after !== "string" || !message.after || message.after.length > 16384)) {
        throw failure("INVALID_REQUEST", "Invalid profile continuation cursor.");
      }
      if (message.scope != null && !SCOPES.includes(message.scope)) {
        throw failure("INVALID_REQUEST", "Invalid profile collection.");
      }
    }

    function assertTab(tab, username) {
      let url;
      try { url = new URL(tab?.url || ""); } catch (_error) {}
      if (url?.hostname === "www.instagram.com" && /^\/(accounts\/login|challenge|checkpoint)(\/|$)/i.test(url.pathname)) {
        throw failure("INSTAGRAM_LOGIN_REQUIRED", "Instagram requires login or a challenge to be completed in the browser.");
      }
      if (url?.origin !== "https://www.instagram.com" ||
          ![`/${username.toLowerCase()}`, `/${username.toLowerCase()}/reels`].includes(url.pathname.replace(/\/$/, "").toLowerCase())) {
        throw failure("PROFILE_ROUTE_CHANGED", "The automation tab left the requested profile.");
      }
    }

    async function waitUntilLoaded(tabId) {
      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error) => {
          if (settled) return;
          settled = true;
          timers.clearTimeout(timeout);
          chrome.tabs.onUpdated.removeListener(updated);
          chrome.tabs.onRemoved.removeListener(removed);
          if (error) reject(error); else resolve();
        };
        const updated = (id, change) => { if (id === tabId && change.status === "complete") finish(); };
        const removed = (id) => { if (id === tabId) finish(failure("AUTOMATION_TAB_CLOSED", "The automation tab was closed.")); };
        const timeout = timers.setTimeout(() => finish(failure("PROFILE_LOAD_TIMEOUT", "Instagram profile loading timed out.")), 45000);
        chrome.tabs.onUpdated.addListener(updated);
        chrome.tabs.onRemoved.addListener(removed);
        chrome.tabs.get(tabId).then((tab) => { if (tab.status === "complete") finish(); }, () => finish(failure("AUTOMATION_TAB_CLOSED", "The automation tab is unavailable.")));
      });
      return chrome.tabs.get(tabId);
    }

    async function execute(message) {
      validateRequest(message);
      await restore();
      if (message.command === "open") {
        if (active && (active.jobId !== message.jobId || active.username !== message.username.toLowerCase())) {
          throw failure("AUTOMATION_BUSY", "Another automation job owns the browser tab.");
        }
        if (active) {
          try {
            const tab = await waitUntilLoaded(active.tabId);
            assertTab(tab, active.username);
            return { opened: true, reused: true, scopes: SCOPES };
          } catch (error) {
            // A closed tab can be recreated for a resumed job. Never navigate
            // a tab the owner has taken elsewhere back to Instagram.
            if (error.code !== "AUTOMATION_TAB_CLOSED") throw error;
            await persist(null);
          }
        }
        const url = `https://www.instagram.com/${message.username}/`;
        let tab;
        let keepWindowOpen = false;
        try {
          tab = await chrome.tabs.create({ url, active: false });
        } catch (error) {
          // Chrome can keep extensions running after the last normal window
          // closes. Create only the requested profile's window in that case.
          if (!/No current window/i.test(error?.message || "")) throw error;
          const window = await chrome.windows.create({ url, type: "normal", focused: false });
          tab = window?.tabs?.[0];
          if (!tab?.id) throw failure("AUTOMATION_TAB_UNAVAILABLE", "Chrome did not create the profile tab.");
          keepWindowOpen = true;
        }
        await persist({ jobId: message.jobId, username: message.username.toLowerCase(), tabId: tab.id,
          ...(keepWindowOpen ? { keepWindowOpen: true } : {}) });
        assertTab(await waitUntilLoaded(tab.id), message.username);
        return { opened: true, reused: false, scopes: SCOPES };
      }
      if (!active || active.jobId !== message.jobId) {
        if (message.command === "close") return { closed: false, scopes: SCOPES };
        throw failure("AUTOMATION_JOB_NOT_OPEN", "Open this job's automation tab before requesting a page.");
      }
      if (message.command === "close") {
        const owned = active;
        await persist(null);
        let tab;
        try { tab = await chrome.tabs.get(owned.tabId); } catch (_error) { return { closed: false }; }
        // Preserve a tab if its route changed (for example, the user took it
        // over to finish a login or browse elsewhere).
        try { assertTab(tab, owned.username); } catch (_error) { return { closed: false, preserved: true }; }
        // Closing the only window that we had to create unloads the profile
        // (even when Chrome's profile picker remains), taking the native port
        // down with it. Release ownership but retain this browsing window.
        if (owned.keepWindowOpen) return { closed: false, preserved: true, reason: "BROWSER_WINDOW_REQUIRED" };
        await chrome.tabs.remove(owned.tabId);
        return { closed: true };
      }
      if (message.username.toLowerCase() !== active.username) {
        throw failure("JOB_PROFILE_MISMATCH", "The requested profile does not match this job.");
      }
      const tab = await waitUntilLoaded(active.tabId);
      assertTab(tab, active.username);
      const response = await chrome.tabs.sendMessage(active.tabId, {
        type: "visual-siphon-instagram:automation-page", username: active.username, after: message.after ?? null,
        ...(message.scope == null ? {} : { scope: message.scope }),
      }, { frameId: 0 });
      if (!response?.ok) throw failure(response?.code || "INSTAGRAM_REQUEST_FAILED", response?.error || "Instagram did not return a profile page.");
      if (!response.page || !Array.isArray(response.page.items)) throw failure("INVALID_PAGE_RESPONSE", "The extension did not return a valid media page.");
      return { page: response.page, scope: response.scope };
    }

    async function respond(message, targetPort) {
      let response;
      try { response = { id: message?.id ?? null, ok: true, ...await execute(message) }; }
      catch (error) {
        response = { id: typeof message?.id === "string" ? message.id.slice(0, 128) : null, ok: false,
          code: error?.code || "AUTOMATION_FAILED",
          error: String(error?.message || "Browser automation failed").replace(/https?:\/\/[^\s]+/gi, "[URL]").slice(0, 600) };
      }
      try { targetPort.postMessage(response); } catch (_error) { /* Native host disconnected; durable host jobs may retry. */ }
    }

    function connect() {
      if (port) return;
      try {
        const connected = chrome.runtime.connectNative(HOST);
        port = connected;
        connected.onMessage.addListener((message) => {
          queue = queue.then(() => port === connected ? respond(message, connected) : undefined).catch(() => {});
        });
        connected.onDisconnect.addListener(() => {
          reportConnectionError(chrome.runtime.lastError);
          if (port === connected) {
            port = null;
            queue = queue.then(async () => {
              await restore();
              if (active) await execute({ id: "disconnect-cleanup", command: "close", jobId: active.jobId });
            }).catch(() => {});
          }
        });
      } catch (error) {
        port = null;
        reportConnectionError(error);
      }
    }

    function start() {
      chrome.runtime.onStartup.addListener(connect);
      chrome.runtime.onInstalled.addListener(connect);
      chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ALARM) connect(); });
      Promise.resolve(chrome.alarms.create(ALARM, { periodInMinutes: 1 })).catch(() => {});
      connect();
    }

    return { start, connect, execute };
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { createController, HOST, ALARM };
  else createController(chrome).start();
})(globalThis);
