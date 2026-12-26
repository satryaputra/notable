import { describe, expect, it } from "vitest";
import { hostedPublicPath } from "./hosted-profile";

describe("hosted public path routing", () => {
  it("keeps the draw.io asset directory off public profile addresses", () => {
    expect(hostedPublicPath("/drawio")).toBeNull();
    expect(hostedPublicPath("/drawio/")).toBeNull();
    expect(hostedPublicPath("/drawio/index.html")).toBeNull();
    expect(hostedPublicPath("/drawio/assets/editor.js")).toBeNull();
  });

  it("still resolves hosted profile and item addresses", () => {
    expect(hostedPublicPath("/alice-canvas")).toEqual({ username: "alice-canvas", slug: null });
    expect(hostedPublicPath("/alice-canvas/playwright-diagram")).toEqual({
      username: "alice-canvas",
      slug: "playwright-diagram",
    });
  });
});
