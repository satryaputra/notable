import { describe, expect, it } from "vitest";
import { prefixPreviewTitle, resolvePreviewIdentity } from "./preview-identity";

const SHA = "517d1d6f9a0b1c2d3e4f5061728394a5b6c7d8e9";
const ORIGIN = "https://pr-42.notable-preview.satryaputra.com";

describe("resolvePreviewIdentity", () => {
  it("resolves a valid versioned preview origin and 40-hex SHA", () => {
    const identity = resolvePreviewIdentity(ORIGIN, SHA);
    expect(identity).toEqual({
      prNumber: 42,
      sha: SHA,
      shortSha: "517d1d6",
      pullRequestUrl: "https://github.com/satryaputra/notable/pull/42",
      titlePrefix: "[PR #42] ",
      badgeText: "Preview · PR #42 · 517d1d6",
    });
  });

  it("normalizes uppercase hex SHA and rejects invalid SHAs", () => {
    expect(resolvePreviewIdentity(ORIGIN, SHA.toUpperCase())?.badgeText).toBe(
      "Preview · PR #42 · 517d1d6",
    );
    for (const sha of [
      undefined,
      "",
      SHA.slice(0, 39),
      `${SHA}a`,
      `g${SHA.slice(1)}`,
      ` ${SHA}`,
      `${SHA}\n`,
      "not-a-sha",
    ]) {
      expect(resolvePreviewIdentity(ORIGIN, sha), String(sha)).toBeNull();
    }
  });

  it.each([
    "https://notable.satryaputra.com",
    "https://notable-preview.satryaputra.com",
    "https://pr-0.notable-preview.satryaputra.com",
    "https://pr-01.notable-preview.satryaputra.com",
    "https://pr-abc.notable-preview.satryaputra.com",
    "https://pr-42.preview.satryaputra.com",
    "https://pr-42.notable.satryaputra.com",
    "https://evil.pr-42.notable-preview.satryaputra.com",
    "https://pr-42.notable-preview.satryaputra.com.evil.example",
    "http://pr-42.notable-preview.satryaputra.com",
    "https://pr-42.notable-preview.satryaputra.com:8443",
    "https://pr-42.notable-preview.satryaputra.com:443",
    "https://pr-42.notable-preview.satryaputra.com.",
    "https://pr-9007199254740992.notable-preview.satryaputra.com",
    "https://pr-999999999999999999999999999999999999999.notable-preview.satryaputra.com",
    "https://pr-42.notable-preview.satryaputra.com/",
    "https://user@pr-42.notable-preview.satryaputra.com",
  ])("fails closed for non-preview or malformed origin %s", (origin) => {
    expect(resolvePreviewIdentity(origin, SHA)).toBeNull();
  });
});

describe("prefixPreviewTitle", () => {
  it("prefixes titles exactly once with the PR tag", () => {
    const identity = resolvePreviewIdentity(ORIGIN, SHA);
    if (!identity) throw new Error("expected preview identity");
    expect(prefixPreviewTitle("Notable", identity)).toBe("[PR #42] Notable");
    expect(prefixPreviewTitle("[PR #42] Notable", identity)).toBe("[PR #42] Notable");
    expect(prefixPreviewTitle("[PR #7] Shared note", identity)).toBe("[PR #42] Shared note");
    expect(prefixPreviewTitle("", identity)).toBe("[PR #42] Notable");
  });
});
