"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync, spawn } = require("node:child_process");

test("Windows launcher preserves binary stdio and Unicode script paths, rejects non-extension callers", { skip: process.platform !== "win32" }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "igdownload-launcher-"));
  try {
    const executable = path.join(directory, "native-host.exe");
    const compiler = path.join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    execFileSync(compiler, ["/nologo", "/target:exe", `/out:${executable}`, path.join(__dirname, "..", "NativeLauncher.cs")], { windowsHide: true });
    const script = path.join(directory, "اختبار binary pipe.cjs");
    fs.writeFileSync(script, "process.stdin.pipe(process.stdout);\n");
    fs.writeFileSync(path.join(directory, "native-launcher.paths"), `${process.execPath}\n${script}\n`);
    const input = Buffer.from(Array.from({ length: 65536 }, (_, i) => i % 256));
    const result = spawnSync(executable, ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/", "--parent-window=0"], { input, timeout: 10000, windowsHide: true });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, String(result.stderr));
    assert.deepEqual(result.stdout, input);
    const invalid = spawnSync(executable, ["https://example.com/"], { timeout: 10000, windowsHide: true });
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout.length, 0);
    const child = spawn(executable, ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"], { windowsHide: true });
    try {
      // Keep stdin open: small requests must round-trip before EOF flushes it.
      const request = Buffer.from([4, 0, 0, 0, 0, 10, 13, 255]);
      const reply = new Promise((resolve, reject) => {
        let received = Buffer.alloc(0);
        const timeout = setTimeout(() => reject(new Error("Live native frame was buffered until EOF")), 3000);
        child.once("error", error => { clearTimeout(timeout); reject(error); });
        child.stdout.on("data", chunk => {
          received = Buffer.concat([received, chunk]);
          if (received.length >= request.length) { clearTimeout(timeout); resolve(received); }
        });
      });
      child.stdin.write(request);
      assert.deepEqual(await reply, request);
    } finally {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.stdin.end();
      await exited;
    }
  } finally {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
