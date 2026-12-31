"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const FIELD = "xdt_api__v1__feed__user_timeline_graphql_connection";

function loadTimeline(fetch, modules = {}) {
  const context = vm.createContext({
    URL, URLSearchParams, fetch, setTimeout, clearTimeout,
    window: { require: (name) => modules[name] },
    document: { cookie: "" },
    sessionStorage: { getItem: () => null, setItem() {} },
  });
  const source = fs.readFileSync(path.join(__dirname, "../src/page-bridge.js"), "utf8");
  // Exercise the real request handler without installing DOM observers.
  vm.runInContext(source.slice(0, source.indexOf('  window.addEventListener("message"')) + `
    globalThis.profileTimeline = profileTimeline;
    globalThis.profileCollection = profileCollection;
  })();`, context);
  context.profileTimeline.collection = context.profileCollection;
  return context.profileTimeline;
}

function collectionFixture({ stories = [], highlights = [], reels = [], user = {}, details = null } = {}) {
  const calls = [];
  const account = { id: "123", pk: "123", username: "example", hd_profile_pic_url_info: { url: "https://scontent.cdninstagram.com/avatar-1.jpg?token=old" }, ...user };
  const connection = (items, next = null) => ({ edges: items.map(node => ({ node })), page_info: { has_next_page: Boolean(next), end_cursor: next } });
  const modules = {
    PolarisRelayEnvironment: { getStore: () => ({ getSource: () => ({ getRecordIDs: () => ["123"], get: () => ({ id: "123", username: "example" }) }) }) },
    PolarisInstapi: { apiGet: async (_path, { query }) => {
      calls.push({ reel: query.reel_ids });
      const items = query.reel_ids.startsWith("highlight:") ? [{ pk: query.reel_ids.slice(10), media_type: 1 }] : stories;
      return { data: { status: "ok", reels: { [query.reel_ids]: { id: query.reel_ids, user: { pk: "123" }, items } } } };
    } },
  };
  for (const name of ["PolarisProfilePageContentQuery", "PolarisProfileReelsTabContentQuery", "PolarisProfileReelsTabContentQuery_connection", "PolarisProfileStoryHighlightsTrayContentQuery", "ProfileStoryHighlightsTrayContentQuery_connection", "PolarisStoriesV3HighlightsPagePaginationQuery"]) {
    modules[name + ".graphql"] = { params: { id: "100" } };
  }
  const handler = loadTimeline(async (_url, { body }) => {
    const name = body.get("fb_api_req_friendly_name"), variables = JSON.parse(body.get("variables"));
    calls.push({ name, variables, id: body.get("doc_id") });
    let data;
    if (name === "PolarisProfilePageContentQuery") data = { user: account };
    else if (name === "PolarisStoriesV3HighlightsPagePaginationQuery") {
      const response = await modules.PolarisInstapi.apiGet("", { query: { reel_ids: variables.reel_ids[0] } });
      data = { xdt_api__v1__feed__reels_media__connection: connection(Object.entries(response.data.reels).map(([id, reel]) => ({ id, ...reel }))) };
    }
    else if (name === "PolarisPostRootQuery") data = { xdt_api__v1__media__shortcode__web_info: { items: details || reels.map(media => ({ ...media, video_versions: [{ url: "https://scontent.cdninstagram.com/reel.mp4" }] })) } };
    else if (name.includes("ReelsTab")) data = { fetch__XDTUserDict: { clips_connection: connection(reels.map(media => ({ media })), variables.after ? null : "reels-next") } };
    else data = { highlights: connection(highlights.map(id => ({ id }))) };
    return { ok: true, json: async () => ({ data }) };
  }, modules);
  modules["PolarisPostRootQuery.graphql"] = { params: { id: "101" } };
  return { handle: handler.collection, calls, modules };
}

test("profile picture uses the HD image and a stable identity independent of signed query tokens", async () => {
  const first = collectionFixture();
  const second = collectionFixture({ user: { hd_profile_pic_url_info: { url: "https://scontent.cdninstagram.com/avatar-1.jpg?token=new" } } });
  const a = await first.handle({ username: "example", scope: "profile_picture" });
  const b = await second.handle({ username: "example", scope: "profile_picture" });
  assert.equal(a.data[FIELD].edges[0].node.pk, b.data[FIELD].edges[0].node.pk);
  assert.equal(a.data[FIELD].page_info.has_next_page, false);
  assert.match(a.data[FIELD].edges[0].node.image_versions2.candidates[0].url, /avatar-1/);
});

test("reels unwrap their own connection and use the correct identity variable during pagination", async () => {
  const f = collectionFixture({ reels: [{ pk: "456", code: "AbCd", media_type: 2 }] });
  const first = await f.handle({ username: "example", scope: "reels" });
  const second = await f.handle({ username: "example", scope: "reels", after: "reels-next" });
  assert.equal(first.data[FIELD].edges[0].node.pk, "456");
  assert.match(first.data[FIELD].edges[0].node.video_versions[0].url, /reel.mp4/);
  assert.equal(second.data[FIELD].page_info.has_next_page, false);
  const queries = f.calls.filter(c => c.name?.includes("ReelsTab"));
  assert.equal(queries[0].variables.id, "123");
  assert.equal(queries[1].variables.id, "123");
  assert.equal(queries[1].variables.after, "reels-next");
});

test("Reels reject mismatched detail identities and missing playable files", async () => {
  const reel = { pk: "456", code: "AbCd", media_type: 2 };
  for (const detail of [{ ...reel, pk: "789", video_versions: [{ url: "https://scontent.cdninstagram.com/wrong.mp4" }] }, reel]) {
    const f = collectionFixture({ reels: [reel], details: [detail] });
    await assert.rejects(f.handle({ username: "example", scope: "reels" }), /playable media/);
  }
});

test("missing lazy Reels definitions use the verified pagination ID and required variable", async () => {
  const f = collectionFixture();
  delete f.modules["PolarisProfileReelsTabContentQuery_connection.graphql"];
  f.modules.Bootloader = { loadModules() { assert.fail("must not wait for a viewer component"); } };
  await f.handle({ username: "example", scope: "reels" });
  const request = f.calls.find(c => c.name?.includes("ReelsTab"));
  assert.equal(request.id, "29285972954340351");
  assert.equal(request.variables.__relay_internal__pv__PolarisShortDramaEnabledrelayprovider, false);
});

test("highlights paginate through each album instead of exporting only the first album", async () => {
  const f = collectionFixture({ highlights: ["highlight:111", "highlight:222"] });
  const first = await f.handle({ username: "example", scope: "highlights" });
  const second = await f.handle({ username: "example", scope: "highlights", after: first.data[FIELD].page_info.end_cursor });
  assert.equal(first.data[FIELD].edges[0].node.pk, "111");
  assert.equal(second.data[FIELD].edges[0].node.pk, "222");
  assert.equal(second.data[FIELD].page_info.has_next_page, false);
  assert.deepEqual(f.calls.filter(c => c.reel).map(c => c.reel), ["highlight:111", "highlight:222"]);
  assert.equal(f.calls.filter(c => c.name?.includes("TrayContent")).length, 1);
});

test("stories use the requested account and empty sections terminate explicitly", async () => {
  const f = collectionFixture();
  for (const scope of ["stories", "highlights"]) {
    const page = await f.handle({ username: "example", scope });
    assert.equal(page.data[FIELD].edges.length, 0);
    assert.equal(page.data[FIELD].page_info.has_next_page, false);
  }
  assert.equal(f.calls.find(c => c.reel).reel, "123");
});

test("unknown collections, malicious highlight IDs, wrong owners and partial stories fail closed", async () => {
  const f = collectionFixture();
  await assert.rejects(f.handle({ username: "example", scope: "arbitrary" }), /Invalid/);
  await assert.rejects(f.handle({ username: "example", scope: "highlights", after: JSON.stringify({ ids: ["https://evil.test"], tray: null }) }), /Invalid highlights/);
  for (const reel of [
    { user: { pk: "999" }, items: [] },
    { user: { pk: "123" }, items: [], media_count: 2 },
    { user: { pk: "123" }, items: [], more_available: true },
  ]) {
    f.modules.PolarisInstapi.apiGet = async () => ({ data: { reels: { "123": reel } } });
    await assert.rejects(f.handle({ username: "example", scope: "stories" }), /incomplete or mismatched/);
  }
});

const fieldError = {
  message: "A server error field_exception occured. Check server logs for details.",
  path: [FIELD, "edges", 0, "node", "location", "profile_pic_url"],
};

test("profile requests supply the required Threads-style comments variable on initial and later pages", async () => {
  const requiredVariable = "__relay_internal__pv__PolarisThreadsStyleCommentsEnabledrelayprovider";
  const result = { data: { [FIELD]: { edges: [], page_info: { has_next_page: false } } } };
  const requests = [];
  const timeline = loadTimeline(async (_url, { body }) => {
    const variables = JSON.parse(body.get("variables"));
    requests.push({ name: body.get("fb_api_req_friendly_name"), id: body.get("doc_id"), variables });
    return { ok: true, json: async () => typeof variables[requiredVariable] === "boolean"
      ? result
      : { errors: [{ message: "A server error missing_required_variable_value occured. Check server logs for details." }] } };
  }, { PolarisProfilePostsQuery_instagramRelayOperation: "28834890909485062" });

  assert.equal(await timeline({ username: "example" }), result);
  assert.equal(await timeline({ username: "example", after: "next-page" }), result);
  assert.equal(requests[0].name, "PolarisProfilePostsQuery");
  assert.equal(requests[0].id, "28834890909485062");
  assert.equal(requests[1].name, "PolarisProfilePostsTabContentQuery_connection");
  assert.equal(requests[1].variables.after, "next-page");
  for (const { variables } of requests) {
    assert.equal(variables[requiredVariable], false);
    assert.equal(variables.__relay_internal__pv__PolarisSEOIsCrawlerrelayprovider, false);
  }
});

test("current query IDs and all provided variables stay paired on both profile pages", async () => {
  const result = { data: { [FIELD]: { edges: [], page_info: { has_next_page: false } } } };
  const newFlag = "__relay_internal__pv__NewInstagramFeature";
  const queries = ["PolarisProfilePostsQuery", "PolarisProfilePostsTabContentQuery_connection"];
  const modules = Object.fromEntries(queries.map((name, index) => [name + ".graphql", {
    default: { params: { id: String(100 + index), providedVariables: {
      [newFlag]: { get: () => true },
      __relay_internal__pv__PolarisSEOIsCrawlerrelayprovider: { default: { get: () => false } },
      include_multi_captions: { get: () => false },
    } } },
  }]));
  let page = 0;
  const timeline = loadTimeline(async (_url, { body }) => {
    assert.equal(body.get("doc_id"), String(100 + page++));
    const variables = JSON.parse(body.get("variables"));
    assert.equal(variables[newFlag], true);
    assert.equal(variables.include_multi_captions, false);
    assert.equal(variables.__relay_internal__pv__PolarisSEOIsCrawlerrelayprovider, false);
    assert.equal(variables.username, "example");
    return { ok: true, json: async () => result };
  }, modules);
  await timeline({ username: "example" });
  await timeline({ username: "example", after: "next-page" });
  assert.equal(page, 2);
});

test("unresolved provided variables fail before sending a stale query", async () => {
  for (const provider of [{}, { get: () => undefined }]) {
    const timeline = loadTimeline(() => assert.fail("must not send an incomplete request"), {
      "PolarisProfilePostsQuery.graphql": { params: { providedVariables: {
        __relay_internal__pv__RequiredFeature: provider,
      } } },
    });
    await assert.rejects(timeline({ username: "example" }), /provider is unavailable|unsupported profile query variable/);
  }
});

test("profile requests preserve media and pagination despite unrelated GraphQL field errors", async () => {
  const pages = ["next-page", null].map((cursor, index) => ({
    data: { [FIELD]: {
      edges: [{ node: { pk: String(index + 1), display_url: "https://scontent.cdninstagram.com/photo.jpg" } }],
      page_info: { has_next_page: Boolean(cursor), end_cursor: cursor },
    } },
    errors: [fieldError],
  }));
  let request = 0;
  const timeline = loadTimeline(async (_url, { body }) => {
    const variables = JSON.parse(body.get("variables"));
    assert.equal(variables.after, request === 0 ? undefined : "next-page");
    return { ok: true, json: async () => pages[request++] };
  });
  const first = await timeline({ username: "example" });
  assert.equal(first, pages[0]);
  const second = await timeline({ username: "example", after: first.data[FIELD].page_info.end_cursor });
  assert.equal(second, pages[1]);
});

test("empty profile timelines are valid even with field errors", async () => {
  const result = { data: { [FIELD]: { edges: [], page_info: { has_next_page: false } } }, errors: [fieldError] };
  const timeline = loadTimeline(async () => ({ ok: true, json: async () => result }));
  assert.equal(await timeline({ username: "example" }), result);
});

test("missing timelines still report GraphQL errors or the missing-data message", async () => {
  for (const result of [{ errors: [fieldError] }, { data: { [FIELD]: null }, errors: [fieldError] }, { data: {} }]) {
    const timeline = loadTimeline(async () => ({ ok: true, json: async () => result }));
    await assert.rejects(timeline({ username: "example" }), {
      message: result.errors ? fieldError.message : "Instagram returned no profile timeline data",
    });
  }
});

test("HTTP failures still abort profile requests", async () => {
  for (const status of [429, 500]) {
    const timeline = loadTimeline(async () => ({ ok: false, status }));
    await assert.rejects(timeline({ username: "example" }), {
      message: status === 429
        ? "Instagram is temporarily limiting downloads. Try again later."
        : "Instagram request failed (500)",
    });
  }
});
