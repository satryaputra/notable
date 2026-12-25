import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { fetchVisitorAllowDownload } from "./visitorDownload";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function shareResponse(options: { allowDownload: boolean }): Response {
  return new Response(null, {
    status: 204,
    headers: { "x-share-allow-download": options.allowDownload ? "1" : "0" },
  });
}

describe("fetchVisitorAllowDownload", () => {
  it("reads a file-share download grant from headers without parsing the blob", async () => {
    let jsonParsed = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("/api/share/file-token?permission=download");
      const resp = shareResponse({ allowDownload: true });
      const originalJson = resp.json.bind(resp);
      resp.json = async () => {
        jsonParsed = true;
        return originalJson();
      };
      return resp;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(fetchVisitorAllowDownload("file-token")).resolves.toBe(true);
    expect(jsonParsed).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads a nested folder-file download grant without parsing the blob", async () => {
    let jsonParsed = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("/api/share/folder-token/files/nested-1?permission=download");
      const resp = shareResponse({ allowDownload: false });
      const originalJson = resp.json.bind(resp);
      resp.json = async () => {
        jsonParsed = true;
        return originalJson();
      };
      return resp;
    });
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(fetchVisitorAllowDownload("folder-token", "nested-1")).resolves.toBe(false);
    expect(jsonParsed).toBe(false);
  });

  it("rejects revoked or missing shares instead of treating them as downloadable", async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
    ) as typeof fetch;

    await expect(fetchVisitorAllowDownload("revoked-token")).rejects.toBeInstanceOf(ApiError);
    await expect(fetchVisitorAllowDownload("folder-token", "nested-1")).rejects.toMatchObject({
      status: 404,
    });
  });
});
