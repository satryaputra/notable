import { describe, expect, it } from "vitest";
import {
  DRAWIO_COMPRESSED_XML,
  DRAWIO_XML,
  GIF,
  INVALID_DRAWIO_XML,
  INVALID_IMAGES,
  JPEG,
  MARKDOWN_BINARY,
  MARKDOWN_HTML,
  MARKDOWN_VALID,
  PNG,
  VALID_IMAGES,
  WEBP,
} from "../src/lib/hosted-content-fixtures";
import {
  assertMemberImageBytes,
  looksLikeMarkdown,
  sniffSupportedImage,
  validateImportedDrawio,
  validateImportedMarkdown,
} from "./hosted-file-policy";

const CAP = 5 * 1024 * 1024;

describe("hosted member image bytes", () => {
  it("accepts real complete PNG, JPEG and WebP files when the declared type matches", () => {
    for (const [, mime, bytes] of VALID_IMAGES) {
      expect(sniffSupportedImage(bytes)).toBe(mime);
      expect(assertMemberImageBytes(bytes, mime, CAP)).toBeNull();
    }
  });

  it("rejects truncated, corrupted, mismatched, unsupported and oversized images", () => {
    for (const [, mime, bytes] of INVALID_IMAGES) {
      expect(assertMemberImageBytes(bytes, mime, CAP)).not.toBeNull();
    }
    expect(assertMemberImageBytes(PNG, "image/png", PNG.byteLength - 1)).toMatch(/too large/i);
    expect(assertMemberImageBytes(GIF, "image/gif", CAP)).toMatch(/PNG, JPEG and WebP/i);
    expect(sniffSupportedImage(GIF)).toBeNull();
  });

  it("rejects prefixes of every supported format, not just signature-only stubs", () => {
    for (const valid of [PNG, JPEG, WEBP]) {
      for (let cut = 1; cut < valid.length; cut++) {
        expect(sniffSupportedImage(valid.subarray(0, cut))).toBeNull();
      }
    }
  });
});

describe("hosted member imports", () => {
  it("accepts Markdown text and rejects binary or HTML site content", () => {
    expect(validateImportedMarkdown(new TextEncoder().encode(MARKDOWN_VALID))).toBeNull();
    expect(looksLikeMarkdown(MARKDOWN_VALID)).toBe(true);
    expect(validateImportedMarkdown(MARKDOWN_BINARY)).toMatch(/Markdown/i);
    expect(validateImportedMarkdown(new TextEncoder().encode(MARKDOWN_HTML))).toMatch(/HTML/i);
  });

  it("accepts uncompressed and compressed draw.io documents", () => {
    expect(validateImportedDrawio(DRAWIO_XML)).toBeNull();
    expect(validateImportedDrawio(DRAWIO_COMPRESSED_XML)).toBeNull();
    expect(validateImportedDrawio("<mxfile host='Notable'/>")).toBeNull();
    expect(
      validateImportedDrawio("<!DOCTYPE mxfile><mxGraphModel><root/></mxGraphModel>"),
    ).toBeNull();
  });

  it("rejects incomplete, malformed or wrapped draw.io XML", () => {
    for (const [, xml] of INVALID_DRAWIO_XML) {
      expect(validateImportedDrawio(xml), xml.slice(0, 60)).toMatch(/draw\.io|empty/i);
    }
  });
});
