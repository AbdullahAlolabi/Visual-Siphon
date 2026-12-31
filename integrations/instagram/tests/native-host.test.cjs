"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { NativeChannel } = require("../native-host.cjs");

const job = { job_id: "44b1ba6f-f690-42dc-9b62-9d97a0ac081f", username: "example" };

function frame(value) {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  const result = Buffer.alloc(data.length + 4);
  result.writeUInt32LE(data.length, 0);
  data.copy(result, 4);
  return result;
}

function fixture(t) {
  const input = new PassThrough();
  const output = new PassThrough();
  const sent = [];
  let buffered = Buffer.alloc(0);
  output.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32LE(0);
      if (buffered.length < length + 4) break;
      sent.push(JSON.parse(buffered.subarray(4, length + 4).toString("utf8")));
      buffered = buffered.subarray(length + 4);
    }
  });
  const channel = new NativeChannel(input, output);
  t.after(() => channel.close());
  return { channel, input, output, sent };
}

test("native requests use little-endian framing and responses tolerate split header and body", async (t) => {
  const f = fixture(t);
  const pending = f.channel.request("page", job, { after: "continuation" });
  assert.deepEqual({ ...f.sent[0], id: "dynamic" }, {
    id: "dynamic", command: "page", jobId: job.job_id, username: "example", after: "continuation",
  });
  assert.match(f.sent[0].id, /^[0-9a-f-]{36}$/);
  const expected = { id: f.sent[0].id, ok: true, page: { items: [], pageInfo: { hasNextPage: false, endCursor: null } } };
  const response = frame(expected);
  f.input.write(response.subarray(0, 2));
  assert.equal(f.channel.pending.size, 1);
  f.input.write(response.subarray(2, 8));
  assert.equal(f.channel.pending.size, 1);
  f.input.write(response.subarray(8));
  assert.deepEqual(await pending, expected);
  assert.equal(f.channel.pending.size, 0);
  assert.equal(f.channel.buffer.length, 0);
});

test("multiple coalesced frames correlate out-of-order replies and ignore unknown response IDs", async (t) => {
  const f = fixture(t);
  const first = f.channel.request("open", job);
  const second = f.channel.request("page", job);
  const firstResponse = { id: f.sent[0].id, ok: true, opened: true };
  const secondResponse = { id: f.sent[1].id, ok: true, page: { items: [] } };
  f.input.write(Buffer.concat([frame({ id: "unknown-response", ok: true }), frame(secondResponse), frame(firstResponse)]));
  assert.deepEqual(await first, firstResponse);
  assert.deepEqual(await second, secondResponse);
  assert.equal(f.channel.pending.size, 0);
  assert.equal(f.channel.closed, false);
});

test("browser-declared errors reject only their correlated request and keep the channel usable", async (t) => {
  const f = fixture(t);
  const failed = f.channel.request("page", job);
  const rejected = assert.rejects(failed, (error) => error.message === "x".repeat(350));
  f.input.write(frame({ id: f.sent[0].id, ok: false, error: "x".repeat(1000) }));
  await rejected;
  const next = f.channel.request("close", job);
  f.input.write(frame({ id: f.sent[1].id, ok: true, closed: true }));
  assert.equal((await next).closed, true);
  assert.equal(f.channel.closed, false);
});

test("malformed JSON and non-object or uncorrelatable frames shut both streams and abort pending work", async (t) => {
  for (const payload of [Buffer.from("{broken"), null, [], 42, "hello", { ok: true }, { id: 12, ok: true }]) {
    await t.test(JSON.stringify(payload), async (subtest) => {
      const f = fixture(subtest);
      const pending = f.channel.request("page", job);
      const rejected = assert.rejects(pending, /Browser bridge disconnected/);
      f.input.write(frame(payload));
      await rejected;
      assert.equal(f.channel.closed, true);
      assert.equal(f.channel.controller.signal.aborted, true);
      assert.equal(f.channel.pending.size, 0);
      assert.equal(f.input.destroyed, true);
      assert.equal(f.output.writableEnded, true);
      await assert.rejects(f.channel.request("open", job), /Browser bridge disconnected/);
    });
  }
});

test("zero and oversized length prefixes close immediately without waiting for a body", async (t) => {
  for (const length of [0, 2 * 1024 * 1024 + 1, 0xffffffff]) {
    await t.test(String(length), async (subtest) => {
      const f = fixture(subtest);
      const pending = f.channel.request("page", job);
      const rejected = assert.rejects(pending, /Browser bridge disconnected/);
      const header = Buffer.alloc(4);
      header.writeUInt32LE(length, 0);
      f.input.write(header);
      await rejected;
      assert.equal(f.channel.closed, true);
      assert.equal(f.input.destroyed, true);
      assert.equal(f.output.writableEnded, true);
      assert.equal(f.channel.controller.signal.aborted, true);
    });
  }
});

test("browser stdin end rejects every pending request and sends one cancellation signal", async (t) => {
  const f = fixture(t);
  let aborts = 0;
  f.channel.controller.signal.addEventListener("abort", () => { aborts++; });
  const pending = [f.channel.request("open", job), f.channel.request("page", job)];
  const rejected = pending.map((result) => assert.rejects(result, /Browser bridge disconnected/));
  f.input.end();
  await Promise.all(rejected);
  f.channel.close();
  assert.equal(aborts, 1);
  assert.equal(f.channel.pending.size, 0);
  assert.equal(f.output.writableEnded, true);
});

test("input and output stream errors cancel active browser work", async (t) => {
  for (const stream of ["input", "output"]) {
    await t.test(stream, async (subtest) => {
      const f = fixture(subtest);
      const rejected = assert.rejects(f.channel.request("page", job), /Browser bridge disconnected/);
      f[stream].emit("error", new Error("Browser pipe failed"));
      await rejected;
      assert.equal(f.channel.controller.signal.aborted, true);
      assert.equal(f.input.destroyed, true);
      assert.equal(f.output.writableEnded, true);
    });
  }
});

test("stream closure without an end or error event cancels pending work", async (t) => {
  for (const stream of ["input", "output"]) {
    await t.test(stream, async (subtest) => {
      const f = fixture(subtest);
      const pending = f.channel.request("page", job).catch((error) => error);
      f[stream].destroy();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(f.channel.closed, true, `${stream} close must disconnect the native channel`);
      assert.equal(f.channel.controller.signal.aborted, true);
      assert.match((await pending).message, /Browser bridge disconnected/);
      assert.equal(f.channel.pending.size, 0);
    });
  }
});
