// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { noteDraft } from "./draft";

describe("interrupted note saves", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it("keeps the original version and even an intentional empty edit", () => {
    const edit = { version: 4, source: "" };
    noteDraft("one").write(edit);
    expect(noteDraft("one").read()).toEqual(edit);
    expect(noteDraft("two").read()).toBeNull();
    noteDraft("one").write(null);
    expect(noteDraft("one").read()).toBeNull();
  });

  it("does not let an earlier acknowledgement remove later work", () => {
    const pending = { version: 7, source: "second" };
    const previous = noteDraft("one");
    noteDraft("one").write(pending);
    previous.acknowledge("first");
    expect(noteDraft("one").read()).toEqual(pending);
    previous.acknowledge("second");
    expect(noteDraft("one").read()).toBeNull();
  });

  it("does not store visitor edits and tolerates unavailable storage", () => {
    const pending = { version: 1, source: "private" };
    noteDraft().write(pending);
    expect(sessionStorage.length).toBe(0);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    noteDraft("one").write(pending);
    expect(noteDraft("one").read()).toBeNull();
  });
});
