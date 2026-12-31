(function initializeAutomationContent(global) {
  "use strict";

  const TYPE = "visual-siphon-instagram:automation-page";
  const FIELD = "xdt_api__v1__feed__user_timeline_graphql_connection";
  const SCOPES = ["posts", "reels", "stories", "highlights", "profile_picture"];

  function failure(code, message) {
    return Object.assign(new Error(message), { code });
  }

  function validUsername(value) {
    return typeof value === "string" && /^[a-z0-9._]{1,30}$/i.test(value) &&
      value !== "." && value !== ".." && !value.includes("..");
  }

  function assertProfile(url, username) {
    const current = new URL(url);
    if (current.protocol !== "https:" || current.hostname !== "www.instagram.com") {
      throw failure("PROFILE_ROUTE_CHANGED", "The automation tab left Instagram.");
    }
    if (/^\/(accounts\/login|challenge|checkpoint)(\/|$)/i.test(current.pathname)) {
      throw failure("INSTAGRAM_LOGIN_REQUIRED", "Instagram requires login or a challenge to be completed in the browser.");
    }
    if (![ `/${username.toLowerCase()}`, `/${username.toLowerCase()}/reels` ].includes(current.pathname.replace(/\/$/, "").toLowerCase())) {
      throw failure("PROFILE_ROUTE_CHANGED", "The automation tab is no longer on the requested profile.");
    }
  }

  function safeError(error) {
    const message = String(error?.message || "Instagram profile request failed")
      .replace(/https?:\/\/[^\s]+/gi, "[URL]").slice(0, 600);
    let code = error?.code || "INSTAGRAM_REQUEST_FAILED";
    if (/temporarily limiting|429|rate.?limit/i.test(message)) code = "INSTAGRAM_RATE_LIMITED";
    else if (/login|required.*log|challenge|checkpoint|not authorized|401|403/i.test(message)) code = "INSTAGRAM_LOGIN_REQUIRED";
    return { ok: false, error: message, code };
  }

  function mediaCount(node, Core) {
    if (!node || typeof node !== "object") {
      throw failure("UNSUPPORTED_MEDIA", "Instagram returned an unsupported media entry.");
    }
    const children = node.carousel_media || node.edge_sidecar_to_children?.edges;
    if (node.media_type === 8 && !children) {
      throw failure("UNSUPPORTED_MEDIA", "Instagram returned a carousel without its media.");
    }
    if (children != null) {
      const declaredCount = node.carousel_media_count ?? node.edge_sidecar_to_children?.count;
      if (!Array.isArray(children) || !children.length ||
          (Number.isInteger(declaredCount) && declaredCount > children.length)) {
        throw failure("UNSUPPORTED_MEDIA", "Instagram returned an incomplete carousel.");
      }
      return children.reduce((count, child) => count + mediaCount(child?.node || child, Core), 0);
    }
    // A video thumbnail is not the video. Fail the page if Instagram omitted
    // the playable URL rather than silently exporting the poster as an MP4.
    if (node.media_type === 2 || node.is_video === true || node.video_url) {
      const videoUrls = [node.video_url, ...(Array.isArray(node.video_versions) ? node.video_versions.map((item) => item?.url) : [])].filter(Boolean);
      const resolved = Core.normalizeApiMedia(node, "unknown");
      if (!resolved.length || !videoUrls.includes(resolved[0].url)) {
        throw failure("UNSUPPORTED_MEDIA", "Instagram returned a video without its playable media.");
      }
    }
    return 1;
  }

  function normalizePage(raw, username, Core) {
    const connection = raw?.data?.[FIELD] || raw?.[FIELD] ||
      (Array.isArray(raw?.edges) && raw.page_info ? raw : null);
    if (!connection || !Array.isArray(connection.edges) ||
        typeof connection.page_info?.has_next_page !== "boolean") {
      throw failure("UNSUPPORTED_PAGINATION", "Instagram did not return a valid profile page and pagination state.");
    }
    const hasNextPage = connection.page_info.has_next_page;
    const cursor = connection.page_info.end_cursor;
    if (hasNextPage && (typeof cursor !== "string" || !cursor.trim() || cursor === "None" || cursor.length > 16384)) {
      throw failure("UNSUPPORTED_PAGINATION", "Instagram indicated another page without a usable continuation cursor.");
    }
    const expected = connection.edges.reduce((count, edge) => count + mediaCount(edge?.node || edge, Core), 0);
    const page = Core.normalizeProfileTimelinePage(raw, username);
    if (!page || page.items.length !== expected || page.items.some((item) => {
      if (!item.pk || item.pk === "media" || !Core.isAllowedMediaUrl(item.url)) return true;
      const url = new URL(item.url);
      return url.protocol !== "https:" || Boolean(url.username || url.password || (url.port && url.port !== "443"));
    })) {
      throw failure("UNSUPPORTED_MEDIA", "Instagram returned media that could not be completely resolved. The page was not accepted.");
    }
    // An older post may retain a former account name. The requested profile
    // owns the job; account metadata must not redirect the output directory.
    page.account.username = username;
    page.pageInfo = { hasNextPage, endCursor: hasNextPage ? cursor : null };
    return page;
  }

  function createHandler({ bridge, Core, runtime, location, document }) {
    return async function handle(message, sender) {
      try {
        if (sender?.id !== runtime.id || sender?.tab) {
          throw failure("UNAUTHORIZED_SENDER", "Only this extension's background process can request a profile page.");
        }
        if (message?.type !== TYPE || !validUsername(message.username) ||
            (message.scope != null && !SCOPES.includes(message.scope)) ||
            (message.after != null && (typeof message.after !== "string" || !message.after || message.after.length > 16384))) {
          throw failure("INVALID_REQUEST", "Invalid profile-page request.");
        }
        assertProfile(location.href, message.username);
        if (document?.querySelector('form[action*="/accounts/login"], input[name="password"]')) {
          throw failure("INSTAGRAM_LOGIN_REQUIRED", "Instagram requires login in the browser.");
        }
        const scope = message.scope || "posts";
        const raw = await bridge(scope === "posts" ? "profile-timeline" : "profile-collection", {
          username: message.username, after: message.after ?? null, ...(scope === "posts" ? {} : { scope }),
        });
        assertProfile(location.href, message.username);
        return { ok: true, scope, page: normalizePage(raw, message.username, Core) };
      } catch (error) {
        return safeError(error);
      }
    };
  }

  function install({ bridge, Core }) {
    if (global.__visualSiphonInstagramAutomationContentInstalled) return;
    global.__visualSiphonInstagramAutomationContentInstalled = true;
    const handle = createHandler({ bridge, Core, runtime: chrome.runtime, location, document });
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type !== TYPE) return false;
      handle(message, sender).then(sendResponse);
      return true;
    });
  }

  const api = { install, createHandler, normalizePage, assertProfile, safeError };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else global.VisualSiphonInstagramAutomationContent = api;
})(globalThis);
