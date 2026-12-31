"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
require("../src/lib.js");
const Core = globalThis.VisualSiphonInstagramCore;
const { createHandler, normalizePage } = require("../src/automation-content.js");
const FIELD = "xdt_api__v1__feed__user_timeline_graphql_connection";
const photo = (pk = "1") => ({ pk, media_type: 1, display_url: `https://scontent.cdninstagram.com/${pk}.jpg` });
const raw = (nodes = [photo()], page_info = { has_next_page: false }) => ({ data: { [FIELD]: { edges: nodes.map((node) => ({ node })), page_info } } });

test("automation rejects incomplete pagination instead of reporting completion", () => {
  for (const pageInfo of [{}, { has_next_page: "false" }, { has_next_page: true }, { has_next_page: true, end_cursor: "None" }]) {
    assert.throws(() => normalizePage(raw([], pageInfo), "example", Core), { code: "UNSUPPORTED_PAGINATION" });
  }
  const empty = normalizePage(raw([]), "example", Core);
  assert.deepEqual(empty.pageInfo, { hasNextPage: false, endCursor: null });
  assert.equal(empty.postCount, 0);
});

test("all carousel media must resolve and requested account owns the export", () => {
  const carousel = { media_type: 8, carousel_media_count: 2, user: { username: "old_name" }, carousel_media: [photo("1"), photo("2")] };
  const page = normalizePage(raw([carousel], { has_next_page: true, end_cursor: "next" }), "example", Core);
  assert.equal(page.items.length, 2);
  assert.equal(page.postCount, 1);
  assert.equal(page.account.username, "example");
  assert.equal(page.pageInfo.endCursor, "next");
  for (const broken of [{ ...carousel, carousel_media: [photo()] }, { media_type: 8, display_url: photo().display_url }, {}, { carousel_media: [photo(), { pk: "2" }] }]) {
    assert.throws(() => normalizePage(raw([broken]), "example", Core), { code: "UNSUPPORTED_MEDIA" });
  }
});

test("unsupported or insecure media URLs are rejected", () => {
  for (const url of ["https://example.com/file.jpg", "http://scontent.cdninstagram.com/x.jpg", "https://user:password@scontent.cdninstagram.com/x.jpg", "https://scontent.cdninstagram.com:8888/x.jpg"]) {
    assert.throws(() => normalizePage(raw([{ ...photo(), display_url: url }]), "example", Core), { code: "UNSUPPORTED_MEDIA" });
  }
  assert.throws(() => normalizePage(raw([{ ...photo(), media_type: 2 }]), "example", Core), { code: "UNSUPPORTED_MEDIA" });
  const page = normalizePage(raw([{ pk: "2", media_type: 2, video_url: "https://scontent.cdninstagram.com/2.mp4" }]), "example", Core);
  assert.equal(page.items[0].mediaType, "video");
});

test("only extension background can request a page from the correct profile", async () => {
  const calls = [];
  const location = { href: "https://www.instagram.com/example/" };
  const handler = createHandler({ Core, runtime: { id: "ours" }, location, document: { querySelector: () => null },
    bridge: async (...args) => { calls.push(args); return raw(); } });
  const request = { type: "visual-siphon-instagram:automation-page", username: "example", after: "cursor" };
  for (const sender of [{}, { id: "other" }, { id: "ours", tab: { id: 4 } }]) {
    assert.equal((await handler(request, sender)).code, "UNAUTHORIZED_SENDER");
  }
  assert.equal(calls.length, 0);
  assert.equal((await handler(request, { id: "ours" })).ok, true);
  assert.deepEqual(calls[0], ["profile-timeline", { username: "example", after: "cursor" }]);
  location.href = "https://www.instagram.com/different/";
  assert.equal((await handler(request, { id: "ours" })).code, "PROFILE_ROUTE_CHANGED");
  location.href = "https://www.instagram.com/challenge/";
  assert.equal((await handler(request, { id: "ours" })).code, "INSTAGRAM_LOGIN_REQUIRED");
  assert.equal(calls.length, 1);
});

test("navigation during fetch is rejected and error URLs are redacted", async () => {
  const location = { href: "https://www.instagram.com/example/" };
  const options = { Core, runtime: { id: "ours" }, location, document: { querySelector: () => null } };
  const request = { type: "visual-siphon-instagram:automation-page", username: "example" };
  const moved = createHandler({ ...options, bridge: async () => { location.href = "https://www.instagram.com/accounts/login/"; return raw(); } });
  assert.equal((await moved(request, { id: "ours" })).code, "INSTAGRAM_LOGIN_REQUIRED");
  location.href = "https://www.instagram.com/example/";
  const failed = createHandler({ ...options, bridge: async () => { throw new Error("429 request https://scontent.cdninstagram.com/a?secret=value"); } });
  const response = await failed(request, { id: "ours" });
  assert.equal(response.code, "INSTAGRAM_RATE_LIMITED");
  assert.doesNotMatch(response.error, /secret|cdninstagram/);
});
