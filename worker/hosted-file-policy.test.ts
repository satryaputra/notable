import { describe, expect, it } from "vitest";
import {
  assertMemberImageBytes,
  looksLikeMarkdown,
  sniffSupportedImage,
  validateImportedDrawio,
  validateImportedMarkdown,
} from "./hosted-file-policy";

const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const JPEG = Uint8Array.from(
  Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
    "base64",
  ),
);
const WEBP = Uint8Array.from(Buffer.from("UklGRhoAAABXRUJQVlA4TAYAAAAvAAAAAEX/I/of", "base64"));
const GIF = Uint8Array.from(
  Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"),
);

describe("hosted member image bytes", () => {
  it("accepts PNG, JPEG and WebP when the declared type matches the bytes", () => {
    expect(sniffSupportedImage(PNG)).toBe("image/png");
    expect(sniffSupportedImage(JPEG)).toBe("image/jpeg");
    expect(sniffSupportedImage(WEBP)).toBe("image/webp");
    expect(assertMemberImageBytes(PNG, "image/png", 5 * 1024 * 1024)).toBeNull();
    expect(assertMemberImageBytes(JPEG, "image/jpeg", 5 * 1024 * 1024)).toBeNull();
    expect(assertMemberImageBytes(WEBP, "image/webp", 5 * 1024 * 1024)).toBeNull();
  });

  it("rejects mismatched bytes, unsupported types and oversized images", () => {
    expect(assertMemberImageBytes(PNG, "image/jpeg", 5 * 1024 * 1024)).toMatch(/match/i);
    expect(assertMemberImageBytes(GIF, "image/gif", 5 * 1024 * 1024)).toMatch(
      /PNG, JPEG and WebP/i,
    );
    expect(assertMemberImageBytes(PNG, "image/png", PNG.byteLength - 1)).toMatch(/too large/i);
  });

  it("rejects truncated signature-only images while accepting complete fixtures", () => {
    const pngSignature = PNG.subarray(0, 8);
    const jpegSignature = JPEG.subarray(0, 3);
    const webpSignature = WEBP.subarray(0, 12);
    expect(sniffSupportedImage(pngSignature)).toBeNull();
    expect(sniffSupportedImage(jpegSignature)).toBeNull();
    expect(sniffSupportedImage(webpSignature)).toBeNull();
    expect(assertMemberImageBytes(pngSignature, "image/png", 5 * 1024 * 1024)).toMatch(
      /PNG, JPEG and WebP/i,
    );
    expect(sniffSupportedImage(PNG)).toBe("image/png");
    expect(sniffSupportedImage(JPEG)).toBe("image/jpeg");
    expect(sniffSupportedImage(WEBP)).toBe("image/webp");
  });
});

describe("hosted member imports", () => {
  it("accepts Markdown text and rejects binary or HTML site content", () => {
    expect(validateImportedMarkdown(new TextEncoder().encode("# Hello\n"))).toBeNull();
    expect(looksLikeMarkdown("# Hello")).toBe(true);
    expect(validateImportedMarkdown(Uint8Array.from([0, 1, 2, 3]))).toMatch(/Markdown/i);
    expect(
      validateImportedMarkdown(new TextEncoder().encode("<!doctype html><html></html>")),
    ).toMatch(/HTML/i);
  });

  it("accepts draw.io XML and rejects unrelated XML", () => {
    expect(validateImportedDrawio('<mxfile host="Notable"></mxfile>')).toBeNull();
    expect(validateImportedDrawio("<mxGraphModel><root/></mxGraphModel>")).toBeNull();
    expect(
      validateImportedDrawio(
        '<?xml version="1.0"?><!-- diagram --><mxfile host="Notable"></mxfile>',
      ),
    ).toBeNull();
    expect(validateImportedDrawio("<rss><channel/></rss>")).toMatch(/draw.io/i);
  });

  it("requires a draw.io document root rather than an mxfile substring", () => {
    expect(validateImportedDrawio("<rss><mxfile></mxfile></rss>")).toMatch(/draw.io/i);
    expect(validateImportedDrawio("<note>see <mxGraphModel></mxGraphModel></note>")).toMatch(
      /draw.io/i,
    );
    expect(validateImportedDrawio("<mxfileHost></mxfileHost>")).toMatch(/draw.io/i);
  });
});
