import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  PROBE_BODY as WORKER_PROBE_BODY,
  PROBE_PATH as WORKER_PROBE_PATH,
  ROBOTS_TAG as WORKER_ROBOTS_TAG,
  STABLE_HOST_PATTERN as WORKER_STABLE_HOST_PATTERN,
} from "../../worker/preview-private.js";
import {
  PROBE_BODY,
  PROBE_PATH,
  ROBOTS_TAG,
  STABLE_HOST_PATTERN,
  runSmoke,
  stableHostFromInput,
} from "./smoke.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SMOKE_SCRIPT = path.join(ROOT, "scripts", "preview", "smoke.mjs");
const HOST = "pr-1.notable-preview.satryaputra.com";
const EXPECTED_URL = `https://${HOST}${PROBE_PATH}`;
const CLIENT_ID = "test-client-id.access";
const CLIENT_SECRET = "super-secret-value-must-never-leak";
const ACCESS_LOGIN = `https://satryaputra.cloudflareaccess.com/cdn-cgi/access/login/${HOST}?redirect_url=1`;

function response(body, init = {}) {
  return new Response(body, init);
}

function accessChallenge(status = 302, location = ACCESS_LOGIN) {
  return response("", { status, headers: location ? { location } : {} });
}

function authenticatedProbe(overrides = {}) {
  return response(overrides.body ?? PROBE_BODY, {
    status: overrides.status ?? 200,
    headers: {
      "x-robots-tag": overrides.robotsTag ?? ROBOTS_TAG,
      ...(overrides.headers ?? {}),
    },
  });
}

function recordingFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (typeof next === "function") return next();
    if (!next) throw new Error("unexpected fetch call");
    return next;
  };
  return { calls, fetchImpl };
}

function baseOptions(fetchImpl) {
  return {
    pr: 1,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    fetchImpl,
    timeoutMs: 1000,
  };
}

describe("shared private preview probe constants", () => {
  it("uses the same canonical probe constants and stable host regex as the Worker", () => {
    assert.equal(PROBE_PATH, WORKER_PROBE_PATH);
    assert.equal(PROBE_BODY, WORKER_PROBE_BODY);
    assert.equal(ROBOTS_TAG, WORKER_ROBOTS_TAG);
    assert.equal(STABLE_HOST_PATTERN.source, WORKER_STABLE_HOST_PATTERN.source);
  });
});

describe("stable preview host validation", () => {
  it("accepts only exact stable pr-N preview hosts and canonical PR numbers", () => {
    assert.equal(stableHostFromInput({ pr: 1 }), HOST);
    assert.equal(stableHostFromInput({ pr: "42" }), "pr-42.notable-preview.satryaputra.com");
    assert.equal(stableHostFromInput({ host: HOST }), HOST);
  });

  it("rejects version-specific, production, workers.dev and lookalike origins", () => {
    for (const input of [
      { host: "notable-preview.satryaputra.com" },
      { host: "notable.satryaputra.com" },
      { host: `abc123-${HOST}` },
      { host: "pr-0.notable-preview.satryaputra.com" },
      { host: "pr-01.notable-preview.satryaputra.com" },
      { host: `${HOST}.evil.example` },
      { host: `${HOST}:443` },
      { host: `https://${HOST}` },
      { host: `PR-1.notable-preview.satryaputra.com` },
      { host: "notable-preview.satryaputra.com.workers.dev" },
      { pr: 0 },
      { pr: -1 },
      { pr: "1e2" },
      { pr: 1, host: HOST },
      {},
    ]) {
      assert.throws(
        () => stableHostFromInput(input),
        { code: "INVALID_HOST" },
        JSON.stringify(input),
      );
    }
  });
});

describe("runSmoke Access challenge phase", () => {
  it("verifies the HTTPS Access redirect without following it", async () => {
    const { calls, fetchImpl } = recordingFetch([accessChallenge(), authenticatedProbe()]);

    const result = await runSmoke(baseOptions(fetchImpl));

    assert.equal(result.ok, true);
    assert.equal(result.host, HOST);
    assert.equal(result.accessChallenge.mode, "redirect");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, EXPECTED_URL);
    assert.equal(calls[1].url, EXPECTED_URL);
    assert.equal(calls[0].init.redirect, "manual");
    assert.equal(calls[1].init.redirect, "manual");
    assert.equal(calls[0].init.headers["CF-Access-Client-Id"], undefined);
    assert.equal(calls[0].init.headers["CF-Access-Client-Secret"], undefined);
    assert.ok(calls[0].init.signal instanceof AbortSignal);
    assert.ok(calls[1].init.signal instanceof AbortSignal);
  });

  it("accepts the exact Access login challenge with a query or default port", async () => {
    for (const location of [
      `https://satryaputra.cloudflareaccess.com/cdn-cgi/access/login/${HOST}`,
      ACCESS_LOGIN,
      `https://satryaputra.cloudflareaccess.com:443/cdn-cgi/access/login/${HOST}?kid=abc`,
    ]) {
      const { calls, fetchImpl } = recordingFetch([
        accessChallenge(302, location),
        authenticatedProbe(),
      ]);
      const result = await runSmoke(baseOptions(fetchImpl));
      assert.equal(result.ok, true);
      assert.equal(result.accessChallenge.mode, "redirect");
      assert.equal(calls.length, 2);
      assert.equal(calls[0].init.headers["CF-Access-Client-Secret"], undefined);
    }
  });

  it("rejects fake Access tenants and lookalike login origins", async () => {
    for (const location of [
      `https://notable.cloudflareaccess.com/cdn-cgi/access/login/${HOST}`,
      `https://satryaputra.cloudflareaccess.com.evil.example/cdn-cgi/access/login/${HOST}`,
      `https://evil.example/cdn-cgi/access/login/${HOST}`,
      `http://satryaputra.cloudflareaccess.com/cdn-cgi/access/login/${HOST}`,
    ]) {
      const { calls, fetchImpl } = recordingFetch([accessChallenge(302, location)]);
      await assert.rejects(runSmoke(baseOptions(fetchImpl)), { code: "UNEXPECTED_REDIRECT" });
      assert.equal(calls.length, 1);
    }
  });

  it("rejects wrong Access login paths, userinfo, fragments and nondefault ports", async () => {
    for (const location of [
      `https://satryaputra.cloudflareaccess.com/cdn-cgi/access/login`,
      `https://satryaputra.cloudflareaccess.com/cdn-cgi/access/login/pr-2.notable-preview.satryaputra.com`,
      `https://satryaputra.cloudflareaccess.com/cdn-cgi/access/login/${HOST}/extra`,
      `https://satryaputra.cloudflareaccess.com/cdn-cgi/access/wrong/${HOST}`,
      `https://user@satryaputra.cloudflareaccess.com/cdn-cgi/access/login/${HOST}`,
      `https://user:pass@satryaputra.cloudflareaccess.com/cdn-cgi/access/login/${HOST}`,
      `https://satryaputra.cloudflareaccess.com:8443/cdn-cgi/access/login/${HOST}`,
      `https://satryaputra.cloudflareaccess.com/cdn-cgi/access/login/${HOST}#fragment`,
    ]) {
      const { calls, fetchImpl } = recordingFetch([accessChallenge(302, location)]);
      await assert.rejects(runSmoke(baseOptions(fetchImpl)), { code: "UNEXPECTED_REDIRECT" });
      assert.equal(calls.length, 1);
    }
  });

  it("fails when the probe responds 200 without an Access challenge", async () => {
    const { calls, fetchImpl } = recordingFetch([authenticatedProbe()]);
    await assert.rejects(runSmoke(baseOptions(fetchImpl)), { code: "ACCESS_NOT_ENFORCED" });
    assert.equal(calls.length, 1);
  });

  it("rejects redirects to unexpected hosts and never follows them", async () => {
    for (const location of [
      `https://${HOST}/`,
      "https://notable.satryaputra.com/",
      `https://satryaputra.cloudflareaccess.com/cdn-cgi/access/login/${HOST}/../other`,
      `https://satryaputra.cloudflareaccess.com/cdn-cgi/access/login/${HOST}@evil.example`,
      "",
      null,
    ]) {
      const { calls, fetchImpl } = recordingFetch([accessChallenge(302, location)]);
      await assert.rejects(runSmoke(baseOptions(fetchImpl)), { code: "UNEXPECTED_REDIRECT" });
      assert.equal(calls.length, 1);
    }
  });

  it("rejects plain 401/403 denials without sending service credentials", async () => {
    for (const status of [401, 403]) {
      const { calls, fetchImpl } = recordingFetch([accessChallenge(status, null)]);
      await assert.rejects(runSmoke(baseOptions(fetchImpl)), {
        code: "UNEXPECTED_ACCESS_STATUS",
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].init.headers["CF-Access-Client-Id"], undefined);
      assert.equal(calls[0].init.headers["CF-Access-Client-Secret"], undefined);
    }
  });

  it("rejects unexpected non-redirect status codes from the challenge phase", async () => {
    for (const status of [404, 500, 503]) {
      const { calls, fetchImpl } = recordingFetch([response("", { status })]);
      await assert.rejects(runSmoke(baseOptions(fetchImpl)), { code: "UNEXPECTED_ACCESS_STATUS" });
      assert.equal(calls.length, 1);
    }
  });
});

describe("runSmoke authenticated probe phase", () => {
  it("sends Access service credentials only to the exact stable host", async () => {
    const { calls, fetchImpl } = recordingFetch([accessChallenge(), authenticatedProbe()]);
    const result = await runSmoke(baseOptions(fetchImpl));

    assert.equal(result.ok, true);
    assert.deepEqual(Object.keys(calls[1].init.headers).sort(), [
      "CF-Access-Client-Id",
      "CF-Access-Client-Secret",
    ]);
    assert.equal(calls[1].init.headers["CF-Access-Client-Id"], CLIENT_ID);
    assert.equal(calls[1].init.headers["CF-Access-Client-Secret"], CLIENT_SECRET);
    assert.doesNotMatch(JSON.stringify(result), /super-secret-value/);
  });

  it("rejects redirects from the authenticated probe without following", async () => {
    for (const status of [301, 302, 307, 308]) {
      const { calls, fetchImpl } = recordingFetch([
        accessChallenge(),
        response("", { status, headers: { location: ACCESS_LOGIN } }),
      ]);
      await assert.rejects(runSmoke(baseOptions(fetchImpl)), { code: "UNEXPECTED_REDIRECT" });
      assert.equal(calls.length, 2);
    }
  });

  it("returns only the canonical robots tag and never logs raw response headers", async () => {
    const leakedTag = `noindex, nofollow, reflected:${CLIENT_SECRET}`;
    const { fetchImpl } = recordingFetch([
      accessChallenge(),
      authenticatedProbe({ robotsTag: leakedTag }),
    ]);

    const result = await runSmoke(baseOptions(fetchImpl));

    assert.equal(result.ok, true);
    assert.equal(result.probe.robotsTag, ROBOTS_TAG);
    assert.doesNotMatch(JSON.stringify(result), /super-secret-value|reflected:/);
  });

  it("requires noindex in X-Robots-Tag and the exact static probe body", async () => {
    for (const overrides of [
      { robotsTag: "index, follow" },
      { robotsTag: "" },
      { body: "notable app html with secrets" },
      { body: `${PROBE_BODY}${CLIENT_SECRET}` },
      { body: `${PROBE_BODY}${CLIENT_SECRET}`, robotsTag: `noindex, nofollow, ${CLIENT_SECRET}` },
    ]) {
      const { fetchImpl } = recordingFetch([accessChallenge(), authenticatedProbe(overrides)]);
      await assert.rejects(runSmoke(baseOptions(fetchImpl)), (error) => {
        assert.equal(error.code, "PROBE_FAILED");
        assert.doesNotMatch(error.message, /super-secret-value|reflected:/);
        return true;
      });
    }
  });

  it("fails closed when credentials are missing or the configured host disagrees", async () => {
    const { calls, fetchImpl } = recordingFetch([accessChallenge(), authenticatedProbe()]);
    await assert.rejects(runSmoke({ ...baseOptions(fetchImpl), clientSecret: "" }), {
      code: "MISSING_CREDENTIALS",
    });
    await assert.rejects(
      runSmoke({
        ...baseOptions(fetchImpl),
        expectedAllowedHost: "pr-2.notable-preview.satryaputra.com",
      }),
      { code: "HOST_NOT_ALLOWED" },
    );
    assert.equal(calls.length, 0);
  });

  it("times out the anonymous challenge without leaking credentials", async () => {
    const calls = [];
    const hangingFetch = (url, init) => {
      calls.push({ url: String(url), init });
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    };
    await assert.rejects(runSmoke({ ...baseOptions(hangingFetch), timeoutMs: 20 }), (error) => {
      assert.equal(error.code, "TIMEOUT");
      assert.doesNotMatch(error.message, /super-secret-value/);
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it("enforces the timeout when the authenticated second phase hangs", async () => {
    const calls = [];
    const hangingSecondFetch = (url, init) => {
      calls.push({ url: String(url), init });
      if (calls.length === 1) return Promise.resolve(accessChallenge());
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    };
    await assert.rejects(
      runSmoke({ ...baseOptions(hangingSecondFetch), timeoutMs: 20 }),
      (error) => {
        assert.equal(error.code, "TIMEOUT");
        assert.doesNotMatch(error.message, /super-secret-value/);
        return true;
      },
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, EXPECTED_URL);
    assert.equal(calls[1].init.redirect, "manual");
    assert.equal(calls[1].init.headers["CF-Access-Client-Secret"], CLIENT_SECRET);
  });
});

describe("smoke CLI", () => {
  it("exits non-zero without network access when the host is not an exact stable host", () => {
    const result = spawnSync(process.execPath, [SMOKE_SCRIPT, "--host", `abc123-${HOST}`], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PREVIEW_ACCESS_CLIENT_ID: CLIENT_ID,
        PREVIEW_ACCESS_CLIENT_SECRET: CLIENT_SECRET,
      },
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /INVALID_HOST/);
    assert.doesNotMatch(result.stderr, /super-secret-value/);
  });

  it("exits non-zero when Access service credentials are absent", () => {
    const result = spawnSync(process.execPath, [SMOKE_SCRIPT, "--pr", "1"], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PREVIEW_ACCESS_CLIENT_ID: "",
        PREVIEW_ACCESS_CLIENT_SECRET: "",
      },
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /MISSING_CREDENTIALS/);
  });

  it("cross-checks --config PREVIEW_ALLOWED_HOST before any network request", () => {
    const config = "wrangler.preview.toml";
    const matching = spawnSync(process.execPath, [SMOKE_SCRIPT, "--pr", "1", "--config", config], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PREVIEW_ACCESS_CLIENT_ID: "",
        PREVIEW_ACCESS_CLIENT_SECRET: "",
      },
      timeout: 10_000,
    });
    assert.ifError(matching.error);
    assert.equal(matching.status, 1);
    assert.match(matching.stderr, /MISSING_CREDENTIALS/);

    const mismatched = spawnSync(
      process.execPath,
      [SMOKE_SCRIPT, "--pr", "2", "--config", config],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PREVIEW_ACCESS_CLIENT_ID: CLIENT_ID,
          PREVIEW_ACCESS_CLIENT_SECRET: CLIENT_SECRET,
        },
        timeout: 10_000,
      },
    );
    assert.ifError(mismatched.error);
    assert.equal(mismatched.status, 1);
    assert.match(mismatched.stderr, /HOST_NOT_ALLOWED/);
    assert.doesNotMatch(mismatched.stderr, /super-secret-value/);
  });
});
