import { describe, expect, it } from "vitest";
import {
  HOSTED_RESERVED_USERNAMES,
  normalizeHostedUsername,
  validateHostedUsername,
} from "./hosted-username";

describe("hosted username rules", () => {
  it("normalizes a GitHub handle to lowercase", () => {
    expect(normalizeHostedUsername("Alice-Notes")).toBe("alice-notes");
  });

  it("accepts the valid username home", () => {
    expect(validateHostedUsername("home")).toEqual({ ok: true, username: "home" });
  });

  it("accepts boundary lengths 1 and 39 and rejects 0 and 40", () => {
    expect(validateHostedUsername("a")).toEqual({ ok: true, username: "a" });
    expect(validateHostedUsername("a".repeat(39)).ok).toBe(true);
    expect(validateHostedUsername("")).toMatchObject({ ok: false });
    expect(validateHostedUsername("a".repeat(40))).toMatchObject({ ok: false });
  });

  it("rejects whitespace, leading, trailing and consecutive hyphens", () => {
    expect(validateHostedUsername("alice notes")).toMatchObject({ ok: false });
    expect(validateHostedUsername("-alice")).toMatchObject({ ok: false });
    expect(validateHostedUsername("alice-")).toMatchObject({ ok: false });
    expect(validateHostedUsername("alice--notes")).toMatchObject({ ok: false });
  });

  it("rejects reserved route names and protected names", () => {
    for (const name of ["admin", "notable", "satryaputra", "login", "onboarding", "dashboard"]) {
      expect(validateHostedUsername(name)).toMatchObject({ ok: false, reason: "reserved" });
      expect(HOSTED_RESERVED_USERNAMES.has(name)).toBe(true);
    }
  });

  it("rejects non-ASCII before lowercasing so the Kelvin sign cannot fold to k", () => {
    expect("\u212A".toLowerCase()).toBe("k");
    expect(validateHostedUsername("\u212A")).toMatchObject({ ok: false, reason: "invalid" });
    expect(validateHostedUsername("ali\u212Ae")).toMatchObject({ ok: false, reason: "invalid" });
    expect(normalizeHostedUsername("\u212A")).not.toBe("k");
  });

  it("reserves every actual first-path application route", () => {
    for (const name of [
      "account",
      "api",
      "assets",
      "dashboard",
      "f",
      "files",
      "folders",
      "inbox",
      "invite",
      "login",
      "onboarding",
      "projects",
      "public-sites",
      "recent",
      "recents",
      "s",
      "settings",
      "share",
      "shared",
      "shares",
      "sites",
      "starred",
      "tags",
      "trash",
      "users",
      "drawio",
    ]) {
      expect(validateHostedUsername(name)).toMatchObject({ ok: false, reason: "reserved" });
      expect(HOSTED_RESERVED_USERNAMES.has(name)).toBe(true);
    }
  });
});
