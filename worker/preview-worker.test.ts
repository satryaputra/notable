import { describe, expect, it } from "vitest";
import worker from "./index";

const PREVIEW_ORIGIN = "https://pr-42.notable-preview.satryaputra.com";
const PRODUCTION_ORIGIN = "https://notable.satryaputra.com";
const TEST_KEYS = {
  CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsucHJldmlldy5jbGVyay5hY2NvdW50cy5kZXYk",
  CLERK_SECRET_KEY: "sk_test_dummy",
  CLERK_ISSUER: "https://preview.clerk.accounts.dev",
};
const LIVE_KEYS = {
  CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsubm90YWJsZS5zYXRyeWFwdXRyYS5jb20k",
  CLERK_SECRET_KEY: "sk_live_dummy",
  CLERK_ISSUER: "https://clerk.notable.satryaputra.com",
};

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

const SHELL_HTML =
  '<!doctype html><html><head><title>Notable</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" /></head><body><div id="root"></div></body></html>';

function htmlAsset(status = 200): Response {
  return new Response(SHELL_HTML, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function previewEnv(overrides: Record<string, unknown> = {}) {
  let dbCalls = 0;
  let waitUntilCalls = 0;
  const env = {
    DEPLOYMENT_MODE: "hosted",
    HOSTED_DOMAIN: PREVIEW_ORIGIN,
    ...TEST_KEYS,
    ASSETS: { fetch: async (_req: Request) => htmlAsset() },
    DB: {
      prepare() {
        dbCalls += 1;
        throw new Error("preview scheduled handler must not touch D1");
      },
    },
    R2: {},
    ...overrides,
  };
  return {
    env,
    stats: () => ({ dbCalls, waitUntilCalls }),
    countWaitUntil: () => {
      waitUntilCalls += 1;
    },
  };
}

describe("preview Worker response isolation", () => {
  it("marks preview HTML and API responses noindex/nofollow and prefixes the title", async () => {
    const { env } = previewEnv();
    const page = await worker.fetch(
      new Request(`${PREVIEW_ORIGIN}/dashboard`, {
        headers: { host: new URL(PREVIEW_ORIGIN).host },
      }),
      env as never,
      ctx,
    );
    expect(page.status).toBe(200);
    expect(page.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const html = await page.text();
    expect(html).toContain("<title>[PR #42] Notable</title>");
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />');

    const config = await worker.fetch(
      new Request(`${PREVIEW_ORIGIN}/api/config`, {
        headers: { host: new URL(PREVIEW_ORIGIN).host },
      }),
      env as never,
      ctx,
    );
    expect(config.status).toBe(200);
    expect(config.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await config.json()).toMatchObject({
      mode: "hosted",
      clerkPublishableKey: TEST_KEYS.CLERK_PUBLISHABLE_KEY,
    });
  });

  it("keeps bodyless 304 preview responses valid", async () => {
    const { env } = previewEnv({
      ASSETS: {
        fetch: async () =>
          new Response(null, {
            status: 304,
            headers: { "content-type": "text/html; charset=utf-8", etag: '"preview"' },
          }),
      },
    });
    const response = await worker.fetch(
      new Request(`${PREVIEW_ORIGIN}/dashboard`, {
        headers: { host: new URL(PREVIEW_ORIGIN).host },
      }),
      env as never,
      ctx,
    );
    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("preserves production HTML and headers exactly", async () => {
    const { env } = previewEnv({
      HOSTED_DOMAIN: PRODUCTION_ORIGIN,
      ...LIVE_KEYS,
    });
    const response = await worker.fetch(
      new Request(`${PRODUCTION_ORIGIN}/dashboard`, {
        headers: { host: new URL(PRODUCTION_ORIGIN).host },
      }),
      env as never,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-robots-tag")).toBeNull();
    const html = await response.text();
    expect(html).toContain("<title>Notable</title>");
    expect(html).not.toContain("[PR #");
    expect(html).not.toContain("noindex");
  });

  it("does not run destructive scheduled cleanup on a preview", async () => {
    const stub = previewEnv();
    const scheduledCtx = {
      waitUntil: stub.countWaitUntil,
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("preview scheduled handler must not call Clerk or external APIs");
    }) as typeof fetch;
    try {
      await worker.scheduled({} as ScheduledController, stub.env as never, scheduledCtx);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(stub.stats().dbCalls).toBe(0);
    expect(stub.stats().waitUntilCalls).toBe(0);
  });

  it("does not inject a worker badge into the React SPA shell", async () => {
    const { env } = previewEnv({ PREVIEW_SHA: "517d1d6f9a0b1c2d3e4f5061728394a5b6c7d8e9" });
    const response = await worker.fetch(
      new Request(`${PREVIEW_ORIGIN}/dashboard`, {
        headers: { host: new URL(PREVIEW_ORIGIN).host },
      }),
      env as never,
      ctx,
    );
    const html = await response.text();
    expect(html).toContain("<title>[PR #42] Notable</title>");
    expect(html).not.toContain("data-preview-badge");
  });

  it("adds a worker badge to the non-React public HTML fallback only with a trusted PREVIEW_SHA", async () => {
    const sha = "517d1d6f9a0b1c2d3e4f5061728394a5b6c7d8e9";
    const emptyDb = {
      prepare: () => ({
        bind: () => ({ first: async () => null, all: async () => ({ results: [] }) }),
        first: async () => null,
        all: async () => ({ results: [] }),
      }),
      batch: async () => [],
    };
    const { env } = previewEnv({
      PREVIEW_SHA: sha,
      DB: emptyDb,
      ASSETS: {
        fetch: async () => new Response("not html", { status: 404 }),
      },
    });
    const response = await worker.fetch(
      new Request(`${PREVIEW_ORIGIN}/`, { headers: { host: new URL(PREVIEW_ORIGIN).host } }),
      env as never,
      ctx,
    );
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain(
      "<title>[PR #42] Notable · Your engineering tools, in one workspace</title>",
    );
    expect((html.match(/data-preview-badge="true"/g) ?? []).length).toBe(1);
    expect(html).toContain('data-preview-source="worker"');
    expect(html).toContain("Preview · PR #42 · 517d1d6");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const { env: noShaEnv } = previewEnv({
      DB: emptyDb,
      ASSETS: {
        fetch: async () => new Response("not html", { status: 404 }),
      },
    });
    const noSha = await worker.fetch(
      new Request(`${PREVIEW_ORIGIN}/`, { headers: { host: new URL(PREVIEW_ORIGIN).host } }),
      noShaEnv as never,
      ctx,
    );
    expect(await noSha.text()).not.toContain("data-preview-badge");
  });

  it("adds only the robots header to attachment HTML without changing its bytes", async () => {
    const download = "<html><head><title>Export</title></head><body>custom bytes</body></html>";
    const { env } = previewEnv({
      ASSETS: {
        fetch: async () =>
          new Response(download, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-disposition": 'attachment; filename="export.html"',
              etag: '"export"',
              "content-length": String(download.length),
            },
          }),
      },
    });
    const response = await worker.fetch(
      new Request(`${PREVIEW_ORIGIN}/dashboard`, {
        headers: { host: new URL(PREVIEW_ORIGIN).host },
      }),
      env as never,
      ctx,
    );
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.get("etag")).toBe('"export"');
    expect(response.headers.get("content-length")).toBe(String(download.length));
    expect(await response.text()).toBe(download);
  });

  it("rejects preview-domain requests when misconfigured as self-hosted", async () => {
    const { env } = previewEnv({
      DEPLOYMENT_MODE: "self-hosted",
      HOSTED_DOMAIN: undefined,
    });
    const response = await worker.fetch(
      new Request(`${PREVIEW_ORIGIN}/api/config`, {
        headers: { host: new URL(PREVIEW_ORIGIN).host },
      }),
      env as never,
      ctx,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "host not allowed" });
  });

  it("keeps rejected cross-origin requests out of search results", async () => {
    const { env } = previewEnv();
    const response = await worker.fetch(
      new Request(`${PREVIEW_ORIGIN}/api/config`, {
        headers: { host: new URL(PREVIEW_ORIGIN).host, origin: PRODUCTION_ORIGIN },
      }),
      env as never,
      ctx,
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("returns a controlled 403 instead of 500 from account recovery on a preview", async () => {
    const { env } = previewEnv();
    const response = await worker.fetch(
      new Request(`${PREVIEW_ORIGIN}/api/me/deletion/recover`, {
        method: "POST",
        headers: { host: new URL(PREVIEW_ORIGIN).host },
      }),
      env as never,
      ctx,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "hosted account recovery is unavailable" });
  });
});
