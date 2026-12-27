import { describe, expect, it } from "vitest";
import {
  isPreviewDomainAliasHostname,
  isPreviewDomainHostname,
  NOTABLE_FALLBACK_HEADER,
  NOTABLE_HTML_HEADER,
  parsePreviewPrNumber,
  previewBadgeHtml,
  previewClerkKeysValid,
  previewHtml,
  previewTargetFromHost,
  withPreviewResponse,
} from "./preview";

const TEST_KEYS = {
  CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsucHJldmlldy5jbGVyay5hY2NvdW50cy5kZXYk",
  CLERK_SECRET_KEY: "sk_test_dummy",
  CLERK_ISSUER: "https://preview.clerk.accounts.dev",
};

describe("preview host parsing", () => {
  it("parses only canonical versioned preview hostnames", () => {
    expect(parsePreviewPrNumber("pr-42.notable-preview.satryaputra.com")).toBe(42);
    expect(parsePreviewPrNumber("PR-7.Notable-Preview.Satryaputra.com")).toBe(7);
    expect(previewTargetFromHost("pr-42.notable-preview.satryaputra.com")).toEqual({
      prNumber: 42,
      host: "pr-42.notable-preview.satryaputra.com",
      origin: "https://pr-42.notable-preview.satryaputra.com",
      titlePrefix: "[PR #42] ",
    });
    for (const host of [
      "notable-preview.satryaputra.com",
      "pr-0.notable-preview.satryaputra.com",
      "pr-01.notable-preview.satryaputra.com",
      "pr-abc.notable-preview.satryaputra.com",
      "pr-42.notable.satryaputra.com",
      "evil.pr-42.notable-preview.satryaputra.com",
      "pr-42.notable-preview.satryaputra.com.evil.example",
      "pr-42.notable-preview.satryaputra.com.",
      "pr-9007199254740992.notable-preview.satryaputra.com",
      "pr-999999999999999999999999999999999999999.notable-preview.satryaputra.com",
      "pr-42.notable-preview.satryaputra.com:8443",
    ]) {
      expect(parsePreviewPrNumber(host), host).toBeNull();
    }
  });

  it("recognizes the whole preview domain so malformed preview hosts fail closed", () => {
    expect(isPreviewDomainHostname("notable-preview.satryaputra.com")).toBe(true);
    expect(isPreviewDomainHostname("pr-42.notable-preview.satryaputra.com")).toBe(true);
    expect(isPreviewDomainHostname("notable.satryaputra.com")).toBe(false);
    expect(isPreviewDomainHostname("notable-preview.satryaputra.com.evil.example")).toBe(false);
    expect(isPreviewDomainHostname("notable-preview.satryaputra.com.")).toBe(false);
    expect(isPreviewDomainHostname("pr-42.notable-preview.satryaputra.com.")).toBe(false);
  });

  it("recognizes trailing-dot aliases only for fail-closed rejection", () => {
    expect(isPreviewDomainAliasHostname("pr-42.notable-preview.satryaputra.com.")).toBe(true);
    expect(isPreviewDomainAliasHostname("notable-preview.satryaputra.com.")).toBe(true);
    expect(isPreviewDomainAliasHostname("pr-42.notable-preview.satryaputra.com")).toBe(true);
    expect(isPreviewDomainAliasHostname("notable.satryaputra.com.")).toBe(false);
  });
});

describe("preview Clerk test keys", () => {
  it("requires pk_test_ and sk_test_ keys on a non-production test issuer", () => {
    expect(previewClerkKeysValid(TEST_KEYS)).toBe(true);
  });

  it.each([
    ["missing publishable key", { ...TEST_KEYS, CLERK_PUBLISHABLE_KEY: undefined }],
    ["production publishable key", { ...TEST_KEYS, CLERK_PUBLISHABLE_KEY: "pk_live_abcdef123456" }],
    ["missing secret key", { ...TEST_KEYS, CLERK_SECRET_KEY: undefined }],
    ["production secret key", { ...TEST_KEYS, CLERK_SECRET_KEY: "sk_live_abcdef123456" }],
    ["empty secret suffix", { ...TEST_KEYS, CLERK_SECRET_KEY: "sk_test_" }],
    ["missing issuer", { ...TEST_KEYS, CLERK_ISSUER: undefined }],
    ["production issuer", { ...TEST_KEYS, CLERK_ISSUER: "https://clerk.notable.satryaputra.com" }],
    ["unrelated issuer", { ...TEST_KEYS, CLERK_ISSUER: "https://example.com" }],
    ["production alias", { ...TEST_KEYS, CLERK_ISSUER: "https://clerk.notable.satryaputra.com." }],
    ["issuer port", { ...TEST_KEYS, CLERK_ISSUER: "https://preview.clerk.accounts.dev:8443" }],
    ["http issuer", { ...TEST_KEYS, CLERK_ISSUER: "http://preview.clerk.accounts.dev" }],
  ])("rejects %s", (_label, env) => {
    expect(previewClerkKeysValid(env)).toBe(false);
  });
});

describe("previewHtml", () => {
  it("prefixes the title once and adds noindex robots metadata", () => {
    const once = previewHtml(
      "<!doctype html><html><head><title>Notable</title></head><body>ok</body></html>",
      42,
    );
    expect(once).toContain("<title>[PR #42] Notable</title>");
    expect(once).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(previewHtml(once, 42)).toBe(once);
  });

  it("replaces a stale PR title and injects a title when the shell has none", () => {
    const stale = previewHtml("<html><head><title>[PR #7] Shared note</title></head>", 42);
    expect(stale).toContain("<title>[PR #42] Shared note</title>");
    const missing = previewHtml("<html><head></head><body></body></html>", 7);
    expect(missing).toContain("<title>[PR #7] Notable</title>");
    expect(missing).toContain('name="robots"');
  });

  it("overrides an existing index robots meta with noindex, nofollow", () => {
    const out = previewHtml(
      '<html><head><meta content="index, follow" name="robots"><title>Notable</title></head></html>',
      42,
    );
    expect(out).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(out).not.toContain("index, follow");
  });

  it("adds crossorigin=use-credentials only to the same-origin Notable manifest link", () => {
    const shell = previewHtml(
      '<html><head><title>Notable</title><link rel="icon" href="/favicon.svg" /><link rel="manifest" href="/manifest.webmanifest" /></head></html>',
      42,
    );
    expect(shell).toContain(
      '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />',
    );
    expect(shell).toContain('<link rel="icon" href="/favicon.svg" />');
    expect(previewHtml(shell, 42)).toBe(shell);

    const unquoted = previewHtml("<link rel=manifest href=/manifest.webmanifest>", 42);
    expect(unquoted).toContain('crossorigin="use-credentials"');

    const absolute = previewHtml(
      '<html><head><title>Notable</title><link href="https://pr-42.notable-preview.satryaputra.com/manifest.webmanifest" rel="manifest"></head></html>',
      42,
    );
    expect(absolute).toContain('crossorigin="use-credentials"');
  });

  it("upgrades weak crossorigin on the Notable manifest and leaves other manifests alone", () => {
    const upgraded = previewHtml(
      `<html><head><title>Notable</title>
        <link rel="manifest" href="/manifest.webmanifest" crossorigin="anonymous">
        <link rel="manifest" href="/manifest.webmanifest" data-crossorigin="anonymous">
      </head></html>`,
      42,
    );
    expect(upgraded).toContain(
      '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">',
    );
    expect(upgraded).toContain('data-crossorigin="anonymous" crossorigin="use-credentials"');
    expect(previewHtml(upgraded, 42)).toBe(upgraded);

    const untouched = [
      '<link rel="manifest" href="/user-site/manifest.webmanifest" />',
      '<link rel="manifest" href="https://example.com/manifest.webmanifest" />',
      '<link rel="manifest" href="//cdn.example.com/manifest.webmanifest" />',
      '<link rel="manifest" href="https://notable-preview.satryaputra.com/manifest.webmanifest" />',
      '<link rel="stylesheet" href="/manifest.webmanifest" />',
    ].join("");
    const out = previewHtml(`<html><head><title>Notable</title>${untouched}</head></html>`, 42);
    for (const tag of untouched.match(/<link\b[^>]*>/g) ?? []) {
      expect(out).toContain(tag);
    }
    expect(out).not.toContain("use-credentials");
  });
});

describe("previewBadgeHtml", () => {
  const SHA = "517d1d6f9a0b1c2d3e4f5061728394a5b6c7d8e9";

  it("renders a compact accessible worker badge only for a trusted 40-hex SHA", () => {
    const badge = previewBadgeHtml(42, SHA);
    expect(badge).toContain('data-preview-badge="true"');
    expect(badge).toContain('data-preview-source="worker"');
    expect(badge).toContain('href="https://github.com/satryaputra/notable/pull/42"');
    expect(badge).toContain("Preview · PR #42 · 517d1d6");
    expect(badge).toContain('rel="noopener noreferrer"');
    expect(previewBadgeHtml(42, "not-a-sha")).toBeNull();
  });
});

describe("withPreviewResponse", () => {
  const SHA = "517d1d6f9a0b1c2d3e4f5061728394a5b6c7d8e9";
  const SHELL =
    '<!doctype html><html><head><title>Notable</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" /></head><body><div id="root"></div></body></html>';

  function response(body: string | null, headers: Record<string, string> = {}, status = 200) {
    return new Response(body, {
      status,
      headers: { "content-type": "text/html; charset=utf-8", ...headers },
    });
  }

  function marked(body = SHELL, extra: Record<string, string> = {}) {
    return response(body, { [NOTABLE_HTML_HEADER]: "1", ...extra });
  }

  it("rewrites only marked Notable HTML and preserves its validators", async () => {
    const result = await withPreviewResponse(
      marked(SHELL, { etag: '"shell"', "content-length": String(SHELL.length) }),
      42,
    );
    const html = await result.text();
    expect(html).toContain("<title>[PR #42] Notable</title>");
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(html).not.toContain("data-preview-badge");
    expect(result.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(result.headers.get("etag")).toBe('"shell"');
    expect(result.headers.get(NOTABLE_HTML_HEADER)).toBeNull();
  });

  it("injects a single worker badge only for the non-React fallback with a trusted SHA", async () => {
    const fallback = response(
      '<!doctype html><html><head><title>satryaputra · Notable</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"/></head><body><main>profile</main></body></html>',
      { [NOTABLE_HTML_HEADER]: "1", [NOTABLE_FALLBACK_HEADER]: "1" },
    );
    const result = await withPreviewResponse(fallback, 42, { sha: SHA });
    const html = await result.text();
    expect(html).toContain("<title>[PR #42] satryaputra · Notable</title>");
    expect((html.match(/data-preview-badge="true"/g) ?? []).length).toBe(1);
    expect(html).toContain('data-preview-source="worker"');
    expect(html).toContain('href="https://github.com/satryaputra/notable/pull/42"');

    const noSha = await withPreviewResponse(
      response(SHELL, {
        [NOTABLE_HTML_HEADER]: "1",
        [NOTABLE_FALLBACK_HEADER]: "1",
      }),
      42,
    );
    expect(await noSha.text()).not.toContain("data-preview-badge");
  });

  it("adds only the robots header to user sites, downloads and unmarked HTML", async () => {
    const userSite =
      "<!doctype html><html><head><title>My personal site</title></head><body><h1>Custom</h1></body></html>";
    const extras: Array<Record<string, string>> = [
      {},
      { "content-disposition": 'attachment; filename="index.html"' },
    ];
    for (const extra of extras) {
      const input = response(userSite, {
        ...extra,
        etag: '"user-site"',
        "content-length": String(userSite.length),
      });
      const result = await withPreviewResponse(input, 42, { sha: SHA });
      expect(result.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(result.headers.get("etag")).toBe('"user-site"');
      expect(result.headers.get("content-length")).toBe(String(userSite.length));
      expect(await result.text()).toBe(userSite);
    }

    const attachmentShell = marked(SHELL, {
      "content-disposition": 'attachment; filename="notable.html"',
      etag: '"attachment"',
      "content-length": String(SHELL.length),
    });
    const result = await withPreviewResponse(attachmentShell, 42, { sha: SHA });
    expect(result.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(result.headers.get("etag")).toBe('"attachment"');
    expect(result.headers.get("content-length")).toBe(String(SHELL.length));
    expect(await result.text()).toBe(SHELL);
  });

  it("adds the credentialed manifest link only to rewritten marked Notable HTML", async () => {
    const withManifest = SHELL.replace(
      '<link rel="icon" type="image/svg+xml" href="/favicon.svg" />',
      '<link rel="icon" type="image/svg+xml" href="/favicon.svg" /><link rel="manifest" href="/manifest.webmanifest" />',
    );
    const rewritten = await withPreviewResponse(marked(withManifest), 42);
    expect(await rewritten.text()).toContain(
      '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />',
    );
    expect(rewritten.headers.get(NOTABLE_HTML_HEADER)).toBeNull();

    for (const input of [
      response(withManifest, {
        "content-disposition": 'attachment; filename="index.html"',
        "content-length": String(withManifest.length),
      }),
      response(withManifest, { "content-length": String(withManifest.length) }),
    ]) {
      const result = await withPreviewResponse(input, 42, { sha: SHA });
      expect(result.headers.get("content-length")).toBe(String(withManifest.length));
      expect(await result.text()).toBe(withManifest);
    }
  });

  it("never consumes bytes or validators of HEAD, partial, empty or conditional responses", async () => {
    const cases: Array<{
      body: string | null;
      status: number;
      method?: string;
      headers?: Record<string, string>;
    }> = [
      { body: null, status: 200, method: "HEAD", headers: { "content-length": "0" } },
      {
        body: SHELL,
        status: 200,
        method: "HEAD",
        headers: { [NOTABLE_HTML_HEADER]: "1", etag: '"head"' },
      },
      {
        body: SHELL.slice(0, 20),
        status: 206,
        headers: { [NOTABLE_HTML_HEADER]: "1", "content-range": "bytes 0-19/100" },
      },
      { body: null, status: 204, headers: { [NOTABLE_HTML_HEADER]: "1" } },
      { body: null, status: 304, headers: { [NOTABLE_HTML_HEADER]: "1", etag: '"cached"' } },
    ];
    for (const testCase of cases) {
      const input = response(testCase.body, testCase.headers, testCase.status);
      const result = await withPreviewResponse(input, 42, { method: testCase.method });
      expect(result.status, String(testCase.status)).toBe(testCase.status);
      expect(result.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(result.headers.get("etag")).toBe(testCase.headers?.etag ?? null);
      expect(result.headers.get("content-range")).toBe(testCase.headers?.["content-range"] ?? null);
      expect(await result.text()).toBe(testCase.body ?? "");
    }
  });
});
