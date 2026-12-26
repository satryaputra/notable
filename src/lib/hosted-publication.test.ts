import { describe, expect, it } from "vitest";
import { canPublishHostedFile } from "./hosted-publication";

describe("hosted publication eligibility", () => {
  it("lets creators publish Notes and keeps HTML sites and generic files Owner-only", () => {
    expect(canPublishHostedFile("notes", { htmlSites: false, genericUploads: false })).toBe(true);
    expect(canPublishHostedFile("static-site", { htmlSites: false, genericUploads: false })).toBe(
      false,
    );
    expect(canPublishHostedFile("file", { htmlSites: true, genericUploads: false })).toBe(false);
    expect(canPublishHostedFile("static-site", { htmlSites: true, genericUploads: true })).toBe(
      true,
    );
    expect(canPublishHostedFile("file", { htmlSites: true, genericUploads: true })).toBe(true);
    expect(canPublishHostedFile("excalidraw", { htmlSites: false, genericUploads: false })).toBe(
      true,
    );
    expect(canPublishHostedFile("drawio", { htmlSites: false, genericUploads: false })).toBe(true);
  });
});
