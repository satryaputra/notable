import { describe, expect, it } from "vitest";
import { nextAvailableSlug, slugFromTitle, validateHostedSlug } from "./hosted-slug";

describe("hosted publication slugs", () => {
  it("turns a Note title into a readable slug", () => {
    expect(slugFromTitle("Meeting Notes")).toBe("meeting-notes");
  });

  it("uses a safe fallback when the title has no usable characters", () => {
    expect(slugFromTitle("   ")).toBe("note");
    expect(slugFromTitle("!!!")).toBe("note");
    expect(slugFromTitle("")).toBe("note");
    expect(slugFromTitle("!!!", "whiteboard")).toBe("whiteboard");
    expect(slugFromTitle("!!!", "diagram")).toBe("diagram");
  });

  it("accepts numbered suffixes and rejects empty or unsafe slugs", () => {
    expect(validateHostedSlug("meeting-notes")).toEqual({ ok: true, slug: "meeting-notes" });
    expect(validateHostedSlug("meeting-notes-2")).toEqual({ ok: true, slug: "meeting-notes-2" });
    expect(validateHostedSlug("")).toMatchObject({ ok: false });
    expect(validateHostedSlug("Meeting Notes")).toMatchObject({ ok: false });
    expect(validateHostedSlug("../secret")).toMatchObject({ ok: false });
  });

  it("assigns the first free numbered suffix when a slug is already taken", () => {
    expect(nextAvailableSlug("meeting-notes", new Set())).toBe("meeting-notes");
    expect(nextAvailableSlug("meeting-notes", new Set(["meeting-notes"]))).toBe("meeting-notes-2");
    expect(nextAvailableSlug("meeting-notes", new Set(["meeting-notes", "meeting-notes-2"]))).toBe(
      "meeting-notes-3",
    );
  });
});
