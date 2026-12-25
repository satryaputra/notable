import { describe, expect, it } from "vitest";
import worker from "./index";

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

function assetEnv(asset: Response): { ASSETS: { fetch: (req: Request) => Promise<Response> } } {
  return {
    ASSETS: {
      fetch: async () => asset,
    },
  };
}

describe("share token page discovery headers", () => {
  it("passes a bodyless 304 through without transforming HTML", async () => {
    const asset = new Response(null, {
      status: 304,
      headers: {
        etag: '"share-shell"',
        "content-type": "text/html; charset=utf-8",
      },
    });

    const response = await worker.fetch(
      new Request("http://localhost/share/token-1", {
        headers: { "if-none-match": '"share-shell"' },
      }),
      assetEnv(asset) as never,
      ctx,
    );

    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe("");
    expect(response.headers.get("x-robots-tag")?.toLowerCase()).toContain("noindex");
  });

  it("still injects noindex into a 200 share HTML document", async () => {
    const asset = new Response("<!doctype html><html><head><title>Notable</title></head></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });

    const response = await worker.fetch(
      new Request("http://localhost/share/token-1"),
      assetEnv(asset) as never,
      ctx,
    );

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html.toLowerCase()).toContain("noindex");
    expect(response.headers.get("cache-control")).toMatch(/no-store/i);
  });
});
