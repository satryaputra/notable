import { describe, expect, it } from "vitest";
import {
  DEFAULT_HOSTED_LIMITS,
  isHostAllowed,
  isOriginAllowed,
  publicDeploymentConfig,
  resolveDeploymentConfig,
} from "./deployment";

describe("resolveDeploymentConfig", () => {
  it("defaults to self-hosted only when DEPLOYMENT_MODE is absent", () => {
    const result = resolveDeploymentConfig({});
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.config.mode).toBe("self-hosted");
    expect(result.config.hostedDomain).toBeNull();
    expect(result.config.hostedOrigin).toBeNull();
    expect(result.config.registrationEnabled).toBe(false);
  });

  it("rejects explicit blank or non-canonical DEPLOYMENT_MODE values", () => {
    for (const value of ["", "   ", "SELF-HOSTED", "Hosted", " self-hosted ", "hosted "]) {
      const result = resolveDeploymentConfig({ DEPLOYMENT_MODE: value });
      expect(result).toMatchObject({
        ok: false,
        mode: null,
        reason: "invalid_mode",
      });
    }
  });

  it("keeps an explicit self-hosted mode self-hosted even when hosted settings are present", () => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "self-hosted",
      HOSTED_DOMAIN: "notable.satryaputra.com",
      REGISTRATION_ENABLED: "true",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.config.mode).toBe("self-hosted");
    expect(result.config.hostedDomain).toBeNull();
    expect(result.config.hostedOrigin).toBeNull();
    expect(result.config.registrationEnabled).toBe(false);
  });

  it("accepts explicit hosted mode with its configured domain and keeps registration closed by default", () => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: "notable.satryaputra.com",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.config.mode).toBe("hosted");
    expect(result.config.hostedDomain).toBe("notable.satryaputra.com");
    expect(result.config.hostedOrigin).toBe("https://notable.satryaputra.com");
    expect(result.config.registrationEnabled).toBe(false);
    expect(result.config.limits).toEqual(DEFAULT_HOSTED_LIMITS);
  });

  it("only opens hosted registration for the exact value true", () => {
    for (const [value, expected] of [
      ["true", true],
      ["TRUE", false],
      ["True", false],
      [" true ", false],
      ["false", false],
      ["1", false],
      ["yes", false],
      ["", false],
    ] as const) {
      const result = resolveDeploymentConfig({
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: "notable.satryaputra.com",
        REGISTRATION_ENABLED: value,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      expect(result.config.registrationEnabled).toBe(expected);
    }
  });

  it("normalizes a hosted domain written as a URL and keeps its protocol", () => {
    const https = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: "  HTTPS://Notable.Satryaputra.com:443/  ",
    });
    expect(https.ok).toBe(true);
    if (!https.ok) throw new Error(https.message);
    expect(https.config.hostedDomain).toBe("notable.satryaputra.com");
    expect(https.config.hostedOrigin).toBe("https://notable.satryaputra.com");

    const local = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: "http://localhost:5113",
    });
    expect(local.ok).toBe(true);
    if (!local.ok) throw new Error(local.message);
    expect(local.config.hostedDomain).toBe("localhost:5113");
    expect(local.config.hostedOrigin).toBe("http://localhost:5113");
  });

  it("rejects an unknown deployment mode instead of falling back to self-hosted", () => {
    const result = resolveDeploymentConfig({ DEPLOYMENT_MODE: "clerk-only" });
    expect(result).toMatchObject({
      ok: false,
      mode: null,
      reason: "invalid_mode",
    });
  });

  it("fails closed when hosted mode has no domain", () => {
    for (const value of [undefined, "", "   "]) {
      const result = resolveDeploymentConfig({
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: value,
      });
      expect(result).toMatchObject({
        ok: false,
        mode: "hosted",
        reason: "missing_hosted_domain",
      });
    }
  });

  it.each([
    "https://notable.satryaputra.com/path",
    "notable.satryaputra.com/extra",
    "user:pass@notable.satryaputra.com",
    "*.satryaputra.com",
    "notable satryaputra.com",
    "notable.satryaputra.com:0",
    "https://notable.satryaputra.com?x=1",
    "http://notable.satryaputra.com",
    "ftp://notable.satryaputra.com",
  ])("fails closed when HOSTED_DOMAIN is invalid: %s", (domain) => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: domain,
    });
    expect(result).toMatchObject({
      ok: false,
      mode: "hosted",
      reason: "invalid_hosted_domain",
    });
  });

  it("reads hosted limits and falls back to the documented defaults for invalid values", () => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: "notable.satryaputra.com",
      MAX_STORAGE_MB: "250",
      MAX_DOCUMENT_MB: "not-a-number",
      MAX_ATTACHMENT_MB: "0",
      MAX_FILES: "900",
      MAX_FOLDERS: "40",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.config.limits).toEqual({
      maxStorageMb: 250,
      maxDocumentMb: DEFAULT_HOSTED_LIMITS.maxDocumentMb,
      maxAttachmentMb: DEFAULT_HOSTED_LIMITS.maxAttachmentMb,
      maxFiles: 900,
      maxFolders: 40,
    });
  });
});

describe("isHostAllowed", () => {
  const hosted = (domain: string) => {
    const result = resolveDeploymentConfig({ DEPLOYMENT_MODE: "hosted", HOSTED_DOMAIN: domain });
    if (!result.ok) throw new Error(result.message);
    return result.config;
  };
  const selfHosted = () => {
    const result = resolveDeploymentConfig({});
    if (!result.ok) throw new Error(result.message);
    return result.config;
  };

  it("allows any host in self-hosted mode", () => {
    expect(isHostAllowed(selfHosted(), new URL("https://localhost:3838/"), "localhost:3838")).toBe(
      true,
    );
    expect(isHostAllowed(selfHosted(), new URL("https://example.com/"), "example.com")).toBe(true);
  });

  it("allows only the exact configured https host and default port", () => {
    const config = hosted("notable.satryaputra.com");
    expect(
      isHostAllowed(config, new URL("https://notable.satryaputra.com/"), "notable.satryaputra.com"),
    ).toBe(true);
    expect(
      isHostAllowed(
        config,
        new URL("https://notable.satryaputra.com/"),
        "NOTABLE.SATRYAPUTRA.COM:443",
      ),
    ).toBe(true);
    expect(
      isHostAllowed(config, new URL("https://NOTABLE.SATRYAPUTRA.COM/"), "notable.satryaputra.com"),
    ).toBe(true);
    expect(isHostAllowed(config, new URL("https://example.com/"), "example.com")).toBe(false);
    expect(
      isHostAllowed(
        config,
        new URL("https://notable.satryaputra.com.evil.example/"),
        "notable.satryaputra.com.evil.example",
      ),
    ).toBe(false);
    expect(
      isHostAllowed(
        config,
        new URL("https://sub.notable.satryaputra.com/"),
        "sub.notable.satryaputra.com",
      ),
    ).toBe(false);
  });

  it("rejects a mismatched scheme or port on the request URL", () => {
    const config = hosted("notable.satryaputra.com");
    expect(
      isHostAllowed(config, new URL("http://notable.satryaputra.com/"), "notable.satryaputra.com"),
    ).toBe(false);
    expect(
      isHostAllowed(
        config,
        new URL("https://notable.satryaputra.com:8443/"),
        "notable.satryaputra.com:8443",
      ),
    ).toBe(false);
  });

  it("rejects a missing or mismatched Host header", () => {
    const config = hosted("notable.satryaputra.com");
    expect(isHostAllowed(config, new URL("https://notable.satryaputra.com/"), null)).toBe(false);
    expect(isHostAllowed(config, new URL("https://notable.satryaputra.com/"), "")).toBe(false);
    expect(isHostAllowed(config, new URL("https://notable.satryaputra.com/"), "example.com")).toBe(
      false,
    );
    expect(
      isHostAllowed(
        config,
        new URL("https://notable.satryaputra.com/"),
        "notable.satryaputra.com:80",
      ),
    ).toBe(false);
  });

  it("matches an explicit local development port and scheme", () => {
    const config = hosted("http://localhost:8813");
    expect(isHostAllowed(config, new URL("http://localhost:8813/"), "localhost:8813")).toBe(true);
    expect(isHostAllowed(config, new URL("http://localhost:9999/"), "localhost:9999")).toBe(false);
    expect(isHostAllowed(config, new URL("https://localhost:8813/"), "localhost:8813")).toBe(false);
  });
});

describe("isOriginAllowed", () => {
  const hosted = (domain: string) => {
    const result = resolveDeploymentConfig({ DEPLOYMENT_MODE: "hosted", HOSTED_DOMAIN: domain });
    if (!result.ok) throw new Error(result.message);
    return result.config;
  };
  const selfHosted = () => {
    const result = resolveDeploymentConfig({});
    if (!result.ok) throw new Error(result.message);
    return result.config;
  };

  it("accepts absent and matching hosted origins", () => {
    const config = hosted("notable.satryaputra.com");
    expect(isOriginAllowed(config, null)).toBe(true);
    expect(isOriginAllowed(config, undefined)).toBe(true);
    expect(isOriginAllowed(config, "")).toBe(true);
    expect(isOriginAllowed(config, "https://notable.satryaputra.com")).toBe(true);
    expect(isOriginAllowed(config, "HTTPS://NOTABLE.SATRYAPUTRA.COM")).toBe(true);
  });

  it("rejects mismatched or malformed hosted origins", () => {
    const config = hosted("notable.satryaputra.com");
    expect(isOriginAllowed(config, "https://example.com")).toBe(false);
    expect(isOriginAllowed(config, "http://notable.satryaputra.com")).toBe(false);
    expect(isOriginAllowed(config, "https://notable.satryaputra.com:8443")).toBe(false);
    expect(isOriginAllowed(config, "https://notable.satryaputra.com/")).toBe(false);
    expect(isOriginAllowed(config, "https://notable.satryaputra.com/path")).toBe(false);
    expect(isOriginAllowed(config, "null")).toBe(false);
    expect(isOriginAllowed(config, "not-an-origin")).toBe(false);
  });

  it("accepts the local Vite origin configured for hosted development", () => {
    const config = hosted("http://localhost:5113");
    expect(isOriginAllowed(config, "http://localhost:5113")).toBe(true);
    expect(isOriginAllowed(config, "http://localhost:3838")).toBe(false);
  });

  it("does not restrict self-hosted origins", () => {
    expect(isOriginAllowed(selfHosted(), "https://anything.example")).toBe(true);
  });
});

describe("preview deployment isolation", () => {
  const testKeys = {
    CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsucHJldmlldy5jbGVyay5hY2NvdW50cy5kZXYk",
    CLERK_SECRET_KEY: "sk_test_dummy",
    CLERK_ISSUER: "https://preview.clerk.accounts.dev",
  };
  const previewDomain = "https://pr-42.notable-preview.satryaputra.com";

  it("resolves an exact versioned preview host with Clerk test keys", () => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: previewDomain,
      ...testKeys,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.config.mode).toBe("hosted");
    expect(result.config.hostedDomain).toBe("pr-42.notable-preview.satryaputra.com");
    expect(result.config.hostedOrigin).toBe(previewDomain);
    expect(result.config.preview).toEqual({
      prNumber: 42,
      host: "pr-42.notable-preview.satryaputra.com",
      origin: previewDomain,
      titlePrefix: "[PR #42] ",
    });
    expect(publicDeploymentConfig(result.config)).toEqual({
      mode: "hosted",
      hostedDomain: "pr-42.notable-preview.satryaputra.com",
      registrationEnabled: false,
    });
  });

  it.each([
    ["missing Clerk keys", {}],
    ["live publishable key", { ...testKeys, CLERK_PUBLISHABLE_KEY: "pk_live_abcdef123456" }],
    ["live secret key", { ...testKeys, CLERK_SECRET_KEY: "sk_live_abcdef123456" }],
    ["production issuer", { ...testKeys, CLERK_ISSUER: "https://clerk.notable.satryaputra.com" }],
  ])("fails closed on preview without Clerk test keys (%s)", (_label, keys) => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: previewDomain,
      ...keys,
    });
    expect(result).toMatchObject({
      ok: false,
      mode: "hosted",
      reason: "preview_requires_test_clerk_keys",
    });
  });

  it.each([
    "https://notable-preview.satryaputra.com",
    "https://pr-0.notable-preview.satryaputra.com",
    "https://pr-01.notable-preview.satryaputra.com",
    "https://evil.pr-42.notable-preview.satryaputra.com",
    "https://pr-9007199254740992.notable-preview.satryaputra.com",
    "https://pr-999999999999999999999999999999999999999.notable-preview.satryaputra.com",
  ])("fails closed on malformed preview host %s", (domain) => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: domain,
      ...testKeys,
    });
    expect(result).toMatchObject({ ok: false, mode: "hosted", reason: "invalid_preview_host" });
  });

  it.each([
    "https://pr-42.notable-preview.satryaputra.com.",
    "https://pr-42.notable-preview.satryaputra.com:8443",
  ])("fails closed on trailing-dot alias or non-default preview port %s", (domain) => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: domain,
      ...testKeys,
    });
    expect(result).toMatchObject({ ok: false, mode: "hosted", reason: "invalid_hosted_domain" });
  });

  it("rejects preview domain requests when self-hosted mode is misconfigured", () => {
    const selfHosted = resolveDeploymentConfig({});
    if (!selfHosted.ok) throw new Error(selfHosted.message);
    for (const host of [
      "pr-42.notable-preview.satryaputra.com",
      "pr-42.notable-preview.satryaputra.com.",
      "notable-preview.satryaputra.com",
    ]) {
      const url = new URL(`https://${host}/`);
      expect(isHostAllowed(selfHosted.config, url, host), host).toBe(false);
      expect(isOriginAllowed(selfHosted.config, url.origin), host).toBe(false);
    }

    const previewConfig = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: previewDomain,
      ...testKeys,
    });
    if (!previewConfig.ok) throw new Error(previewConfig.message);
    const aliasUrl = new URL("https://pr-42.notable-preview.satryaputra.com./");
    expect(isHostAllowed(previewConfig.config, aliasUrl, aliasUrl.host)).toBe(false);
    expect(isHostAllowed(previewConfig.config, new URL(previewDomain), aliasUrl.host)).toBe(false);
    expect(
      isHostAllowed(
        previewConfig.config,
        new URL("https://pr-42.notable-preview.satryaputra.com:8443/"),
        "pr-42.notable-preview.satryaputra.com:8443",
      ),
    ).toBe(false);
  });

  it("leaves production hosted mode unaffected and rejects preview hostnames", () => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: "notable.satryaputra.com",
      CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsubm90YWJsZS5zYXRyeWFwdXRyYS5jb20k",
      CLERK_SECRET_KEY: "sk_live_dummy",
      CLERK_ISSUER: "https://clerk.notable.satryaputra.com",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.config.preview).toBeNull();
    const previewUrl = new URL(previewDomain);
    expect(isHostAllowed(result.config, previewUrl, previewUrl.host)).toBe(false);
    expect(isOriginAllowed(result.config, previewDomain)).toBe(false);

    const previewConfig = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: previewDomain,
      ...testKeys,
    });
    if (!previewConfig.ok) throw new Error(previewConfig.message);
    const prodUrl = new URL("https://notable.satryaputra.com/");
    expect(isHostAllowed(previewConfig.config, prodUrl, prodUrl.host)).toBe(false);
    expect(isOriginAllowed(previewConfig.config, "https://notable.satryaputra.com")).toBe(false);
    const otherPrUrl = new URL("https://pr-43.notable-preview.satryaputra.com/");
    expect(isHostAllowed(previewConfig.config, otherPrUrl, otherPrUrl.host)).toBe(false);
    expect(isOriginAllowed(previewConfig.config, otherPrUrl.origin)).toBe(false);
  });
});

describe("publicDeploymentConfig", () => {
  it("publishes only safe client configuration for self-hosted mode", () => {
    const result = resolveDeploymentConfig({});
    if (!result.ok) throw new Error(result.message);
    expect(publicDeploymentConfig(result.config)).toEqual({
      mode: "self-hosted",
      hostedDomain: null,
      registrationEnabled: false,
    });
  });

  it("publishes only safe client configuration for hosted mode", () => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: "http://localhost:5113",
      REGISTRATION_ENABLED: "false",
      OWNER_GITHUB_ID: "123456",
    });
    if (!result.ok) throw new Error(result.message);
    const published = publicDeploymentConfig(result.config);
    expect(published).toEqual({
      mode: "hosted",
      hostedDomain: "localhost:5113",
      registrationEnabled: false,
    });
    expect(Object.keys(published).sort()).toEqual(["hostedDomain", "mode", "registrationEnabled"]);
    expect(JSON.stringify(published)).not.toContain("123456");
  });
});
