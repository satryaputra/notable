import { describe, expect, it } from "vitest";
import {
  DEFAULT_HOSTED_LIMITS,
  isHostAllowed,
  publicDeploymentConfig,
  resolveDeploymentConfig,
} from "./deployment";

describe("resolveDeploymentConfig", () => {
  it("defaults to self-hosted when DEPLOYMENT_MODE is absent or blank", () => {
    for (const env of [{}, { DEPLOYMENT_MODE: "" }, { DEPLOYMENT_MODE: "   " }]) {
      const result = resolveDeploymentConfig(env);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      expect(result.config.mode).toBe("self-hosted");
      expect(result.config.hostedDomain).toBeNull();
      expect(result.config.registrationEnabled).toBe(false);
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
    expect(result.config.registrationEnabled).toBe(false);
    expect(result.config.limits).toEqual(DEFAULT_HOSTED_LIMITS);
  });

  it("only opens hosted registration for an explicit true value", () => {
    for (const [value, expected] of [
      ["true", true],
      ["TRUE", true],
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

  it("normalizes a hosted domain written as a URL", () => {
    const result = resolveDeploymentConfig({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: "  HTTPS://Notable.Satryaputra.com:443/  ",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.config.hostedDomain).toBe("notable.satryaputra.com");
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

  it("allows only the configured hosted host", () => {
    const config = hosted("notable.satryaputra.com");
    expect(
      isHostAllowed(config, new URL("https://notable.satryaputra.com/"), "notable.satryaputra.com"),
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

  it("rejects a request whose Host header disagrees with the configured domain", () => {
    const config = hosted("notable.satryaputra.com");
    expect(isHostAllowed(config, new URL("https://notable.satryaputra.com/"), "example.com")).toBe(
      false,
    );
  });

  it("matches an optional port when the hosted domain includes one", () => {
    const config = hosted("localhost:8813");
    expect(isHostAllowed(config, new URL("http://localhost:8813/"), "localhost:8813")).toBe(true);
    expect(isHostAllowed(config, new URL("http://localhost:9999/"), "localhost:9999")).toBe(false);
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
      HOSTED_DOMAIN: "notable.satryaputra.com",
      REGISTRATION_ENABLED: "false",
      OWNER_GITHUB_ID: "123456",
    });
    if (!result.ok) throw new Error(result.message);
    const published = publicDeploymentConfig(result.config);
    expect(published).toEqual({
      mode: "hosted",
      hostedDomain: "notable.satryaputra.com",
      registrationEnabled: false,
    });
    expect(Object.keys(published).sort()).toEqual(["hostedDomain", "mode", "registrationEnabled"]);
    expect(JSON.stringify(published)).not.toContain("123456");
  });
});
