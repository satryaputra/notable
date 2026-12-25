import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createLifecycle, hasChildExited, installWatchdog, withTimeout } from "./harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ACCEPTANCE_SCRIPT = path.join(ROOT, "scripts", "acceptance-14-read-only-sharing.mjs");

function timeoutCount() {
  return process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
}

describe("harness timeout disposal", () => {
  it("clears the race timer after the promise wins", async () => {
    const before = timeoutCount();
    const value = await withTimeout(Promise.resolve("ok"), 30_000, "late");
    assert.equal(value, "ok");
    assert.equal(timeoutCount(), before);
  });

  it("rejects with the given message and clears the timer", async () => {
    const before = timeoutCount();
    await assert.rejects(
      () => withTimeout(new Promise(() => {}), 20, "folder request was not issued"),
      { message: "folder request was not issued" },
    );
    assert.equal(timeoutCount(), before);
  });

  it("resolves timeout without a message and clears the timer", async () => {
    const before = timeoutCount();
    const outcome = await withTimeout(new Promise(() => {}), 20);
    assert.equal(outcome, "timeout");
    assert.equal(timeoutCount(), before);
  });

  it("clears the lifecycle cleanup timer after work wins", async () => {
    const before = timeoutCount();
    const lifecycle = createLifecycle();
    let cleaned = false;
    lifecycle.register(() => {
      cleaned = true;
    });
    await lifecycle.run({ timeoutMs: 8_000 });
    assert.equal(cleaned, true);
    assert.equal(timeoutCount(), before);
  });

  it("treats a signal-killed child as exited", () => {
    assert.equal(hasChildExited({ exitCode: null, signalCode: "SIGTERM" }), true);
    assert.equal(hasChildExited({ exitCode: 0, signalCode: null }), true);
    assert.equal(hasChildExited({ exitCode: null, signalCode: null }), false);
  });
});

describe("acceptance-14 invalid screenshot setup", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "harness-timeout-test-"));
  const shotsFile = path.join(scratch, "not-a-directory");
  writeFileSync(shotsFile, "blocked");

  after(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("cleans the workspace and stops the watchdog when the shots path is invalid", () => {
    const result = spawnSync(process.execPath, [ACCEPTANCE_SCRIPT, "--http-only"], {
      cwd: ROOT,
      env: {
        ...process.env,
        TEMP: scratch,
        TMP: scratch,
        TMPDIR: scratch,
        ACCEPTANCE_14_SHOTS: shotsFile,
        CI: "1",
      },
      encoding: "utf8",
      timeout: 12_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL acceptance-14 script completed without unexpected errors/);
    assert.deepEqual(
      readdirSync(scratch).filter((name) => name.startsWith("notable-14-")),
      [],
    );
    assert.equal(readFileSync(shotsFile, "utf8"), "blocked");
  });
});

describe("watchdog stop", () => {
  it("clears the watchdog timer so the process is not held open", () => {
    const before = timeoutCount();
    const lifecycle = createLifecycle();
    const stop = installWatchdog(60_000, lifecycle, { label: "TEST" });
    assert.equal(timeoutCount(), before + 1);
    stop();
    assert.equal(timeoutCount(), before);
  });
});
