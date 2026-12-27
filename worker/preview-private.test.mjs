import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import worker, {
  isAllowedStableHost,
  PROBE_BODY,
  PROBE_PATH,
  ROBOTS_TAG,
} from "./preview-private.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = readFileSync(path.join(ROOT, "wrangler.preview.toml"), "utf8");
const PRODUCTION_CONFIG = readFileSync(path.join(ROOT, "wrangler.production.toml"), "utf8");
const HOSTED_PRODUCTION_CONFIG = readFileSync(
  path.join(ROOT, "wrangler.hosted.production.toml"),
  "utf8",
);
const ALLOWED_HOST = "pr-1.notable-preview.satryaputra.com";

function configWithoutComments(source) {
  return source
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

function probeRequest(host = ALLOWED_HOST, pathname = PROBE_PATH, method = "GET") {
  return new Request(`https://${host}${pathname}`, {
    method,
    headers: { host },
  });
}

function authenticatedContext() {
  return { access: { aud: "preview-private-probe", getIdentity: async () => null } };
}

describe("wrangler.preview.toml isolates the parent preview Worker", () => {
  const config = configWithoutComments(CONFIG);
  const production = configWithoutComments(PRODUCTION_CONFIG);
  const hostedProduction = configWithoutComments(HOSTED_PRODUCTION_CONFIG);

  it("declares an independent parent Worker with no workers.dev or preview URLs", () => {
    assert.match(config, /^name\s*=\s*"notable-preview"/m);
    assert.match(config, /^main\s*=\s*"worker\/preview-private\.js"/m);
    assert.match(config, /^workers_dev\s*=\s*false/m);
    assert.match(config, /^preview_urls\s*=\s*false/m);
    assert.doesNotMatch(config, /^name\s*=\s*"notable"/m);
  });

  it("serves only preview traffic on the dedicated custom domain", () => {
    assert.match(config, /\[\[routes\]\]/);
    assert.match(config, /^pattern\s*=\s*"notable-preview\.satryaputra\.com"/m);
    assert.match(config, /^custom_domain\s*=\s*true/m);
    assert.match(config, /^previews_enabled\s*=\s*true/m);
    assert.match(config, /^enabled\s*=\s*false/m);
    assert.doesNotMatch(config, /notable\.satryaputra\.com/);
  });

  it("has no production bindings, assets, cron triggers or credential literals", () => {
    assert.doesNotMatch(config, /\[assets\]|\[\[r2_buckets\]\]|\[\[d1_databases\]\]|\[triggers\]/);
    assert.doesNotMatch(config, /\[\[services\]\]|\[\[kv_namespaces\]\]|\[\[queues\]\]/);
    for (const forbiddenKey of [
      "database_id",
      "bucket_name",
      "SESSION_SECRET",
      "CLERK_",
      "ACCESS_",
    ]) {
      assert.doesNotMatch(config, new RegExp(forbiddenKey), forbiddenKey);
    }
    assert.doesNotMatch(production, /notable-preview/);
    assert.doesNotMatch(hostedProduction, /notable-preview/);
  });

  it("explicitly configures exactly one stable probe host", () => {
    assert.match(config, /^PREVIEW_ALLOWED_HOST\s*=\s*"pr-1\.notable-preview\.satryaputra\.com"/m);
    assert.equal((config.match(/^PREVIEW_ALLOWED_HOST\s*=/gm) ?? []).length, 1);
  });
});

describe("private probe Worker host validation", () => {
  it("accepts only canonical stable pr-N hosts on the preview base domain", () => {
    assert.equal(isAllowedStableHost(ALLOWED_HOST), true);
    assert.equal(isAllowedStableHost("pr-42.notable-preview.satryaputra.com"), true);
    for (const host of [
      "notable-preview.satryaputra.com",
      "notable.satryaputra.com",
      "abc123-pr-1.notable-preview.satryaputra.com",
      "pr-0.notable-preview.satryaputra.com",
      "pr-01.notable-preview.satryaputra.com",
      "pr-1.notable-preview.satryaputra.com.example.com",
      "pr-1.notable-preview.satryaputra.com:443",
      "PR-1.notable-preview.satryaputra.com",
      "pr-1.notable-preview-dev.satryaputra.com",
      "notable-preview.satryaputra.com.workers.dev",
      "",
      undefined,
    ]) {
      assert.equal(isAllowedStableHost(host), false, host);
    }
  });
});

describe("private probe Worker fetch seam", () => {
  const env = {
    PREVIEW_ALLOWED_HOST: ALLOWED_HOST,
    SESSION_SECRET: "do-not-echo-this-secret",
    CF_ACCESS_CLIENT_SECRET: "do-not-echo-this-either",
  };

  it("returns the static probe with noindex only for the exact host and probe path", async () => {
    const response = await worker.fetch(probeRequest(), env, authenticatedContext());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-robots-tag"), ROBOTS_TAG);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.text();
    assert.equal(body, PROBE_BODY);
    assert.doesNotMatch(body, /do-not-echo/);
    assert.equal(response.headers.get("location"), null);
  });

  it("denies requests without an Access identity", async () => {
    for (const ctx of [{}, { access: undefined }]) {
      const response = await worker.fetch(probeRequest(), env, ctx);
      assert.equal(response.status, 403);
      assert.equal(response.headers.get("x-robots-tag"), ROBOTS_TAG);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.doesNotMatch(await response.text(), /do-not-echo/);
    }
  });

  it("denies authenticated requests over plain HTTP", async () => {
    const request = new Request(`http://${ALLOWED_HOST}${PROBE_PATH}`, {
      headers: { host: ALLOWED_HOST },
    });
    const response = await worker.fetch(request, env, authenticatedContext());
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("x-robots-tag"), ROBOTS_TAG);
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  it("denies every alternate origin and version-specific preview host", async () => {
    for (const host of [
      "notable-preview.satryaputra.com",
      "notable.satryaputra.com",
      "abc123-pr-1.notable-preview.satryaputra.com",
      "pr-2.notable-preview.satryaputra.com",
      "pr-1.notable-preview.satryaputra.com.evil.example",
      "notable-preview.satryaputra.com.workers.dev",
    ]) {
      const response = await worker.fetch(probeRequest(host), env, authenticatedContext());
      assert.equal(response.status, 403, host);
      assert.equal(response.headers.get("x-robots-tag"), ROBOTS_TAG, host);
      assert.equal(response.headers.get("cache-control"), "no-store", host);
    }
  });

  it("rejects a spoofed Host header that disagrees with the request URL", async () => {
    const request = new Request(`https://${ALLOWED_HOST}${PROBE_PATH}`, {
      headers: { host: "notable.satryaputra.com" },
    });
    const response = await worker.fetch(request, env, authenticatedContext());
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("x-robots-tag"), ROBOTS_TAG);
  });

  it("fails closed when PREVIEW_ALLOWED_HOST is missing or not a stable pr-N host", async () => {
    for (const allowed of [
      undefined,
      "",
      "notable-preview.satryaputra.com",
      "abc123-pr-1.notable-preview.satryaputra.com",
    ]) {
      const response = await worker.fetch(
        probeRequest(),
        { ...env, PREVIEW_ALLOWED_HOST: allowed },
        authenticatedContext(),
      );
      assert.equal(response.status, 403, String(allowed));
      assert.equal(response.headers.get("x-robots-tag"), ROBOTS_TAG);
    }
  });

  it("denies paths and methods outside the single private probe", async () => {
    for (const [pathname, method, status] of [
      ["/", "GET", 404],
      ["/api/workspaces", "GET", 404],
      [PROBE_PATH, "POST", 403],
    ]) {
      const response = await worker.fetch(
        probeRequest(ALLOWED_HOST, pathname, method),
        env,
        authenticatedContext(),
      );
      assert.equal(response.status, status, `${method} ${pathname}`);
      assert.equal(response.headers.get("x-robots-tag"), ROBOTS_TAG);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.doesNotMatch(await response.text(), /do-not-echo/);
    }
  });
});
