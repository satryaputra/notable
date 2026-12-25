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
});
