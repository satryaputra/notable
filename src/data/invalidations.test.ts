import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { shareListKey } from "@/lib/api/query-keys";
import { invalidations } from "./invalidations";

describe("shareMutated invalidation", () => {
  it("refreshes share access through the per-target list prefix once", () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    invalidations.shareMutated(qc, "file", "note-1");

    const keys = spy.mock.calls.map((call) => call[0]?.queryKey);
    const listKey = shareListKey("file", "note-1");
    const accessKey = [...listKey, "access"];

    expect(keys.filter((key) => JSON.stringify(key) === JSON.stringify(listKey))).toHaveLength(1);
    expect(keys.some((key) => JSON.stringify(key) === JSON.stringify(accessKey))).toBe(false);
  });
});
