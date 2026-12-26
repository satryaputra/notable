import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import {
  canDuplicatePublicFile,
  duplicatePublicFile,
  isPublicDuplicateSource,
} from "./publicDuplicate";

const member = {
  username: "bob-notes",
  onboardingComplete: true,
  capabilities: { htmlSites: false, genericUploads: false },
};

const note = { type: "file" as const, kind: "notes", allowDownload: true };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("public file duplication eligibility", () => {
  it("offers duplication only for supported Public files with downloads allowed to onboarded members", () => {
    expect(canDuplicatePublicFile(note, member)).toBe(true);
    expect(canDuplicatePublicFile({ ...note, kind: "excalidraw" }, member)).toBe(true);
    expect(canDuplicatePublicFile({ ...note, kind: "drawio" }, member)).toBe(true);
    expect(canDuplicatePublicFile({ ...note, allowDownload: false }, member)).toBe(false);
    expect(canDuplicatePublicFile({ ...note, type: "folder" }, member)).toBe(false);
    expect(canDuplicatePublicFile({ ...note, kind: "static-site" }, member)).toBe(false);
    expect(canDuplicatePublicFile({ ...note, kind: "file" }, member)).toBe(false);
    expect(canDuplicatePublicFile(note, null)).toBe(false);
    expect(canDuplicatePublicFile(note, { ...member, username: null })).toBe(false);
    expect(canDuplicatePublicFile(note, { ...member, onboardingComplete: false })).toBe(false);
    expect(isPublicDuplicateSource({ ...note, allowDownload: false })).toBe(false);
  });

  it("rechecks download permission at action time before posting", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(JSON.stringify({ ...note, allowDownload: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(duplicatePublicFile("alice-notes", "runbook")).rejects.toMatchObject({
      status: 403,
      message: "Downloads are disabled for this item",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/public/alice-notes/items/runbook");
  });

  it("rechecks availability and returns a private copy id on success", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ files: [{ id: "copy-1", name: "Runbook (copy)" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(note), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await duplicatePublicFile("alice-notes", "runbook");
    expect(result.files[0]?.id).toBe("copy-1");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/public/alice-notes/items/runbook/duplicate");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      credentials: "include",
      cache: "no-store",
    });
  });

  it("surfaces withdrawn pages and quota or permission failures", async () => {
    const unavailable = vi.fn(async () => new Response("{}", { status: 404 }));
    vi.stubGlobal("fetch", unavailable);
    await expect(duplicatePublicFile("alice-notes", "gone")).rejects.toBeInstanceOf(ApiError);
    vi.unstubAllGlobals();

    const quota = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ error: "storage quota exceeded (max 100 MB)" }), {
          status: 413,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(note), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", quota);
    await expect(duplicatePublicFile("alice-notes", "runbook")).rejects.toMatchObject({
      status: 413,
      message: "storage quota exceeded (max 100 MB)",
    });
  });
});
