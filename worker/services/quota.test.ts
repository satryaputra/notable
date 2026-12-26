import { describe, expect, it } from "vitest";
import { DEFAULT_HOSTED_LIMITS } from "../deployment";
import {
  allowsNoGrow,
  growthBytes,
  isImageMime,
  largestImageBytes,
  mbToBytes,
  memberAttachmentCapBytes,
  memberDocumentCapBytes,
  SAFETY_DOCUMENT_BYTES,
  SAFETY_UPLOAD_BYTES,
  storageWarningDue,
} from "./quota";

describe("hosted quota helpers", () => {
  it("checks the largest image in site uploads independently of the document size", () => {
    expect(
      largestImageBytes([
        { contentType: "image/png", bytes: new Uint8Array(8) },
        { contentType: "text/html", bytes: new Uint8Array(10) },
        { contentType: "image/svg+xml", bytes: new Uint8Array(4) },
      ]),
    ).toBe(8);
  });
  it("converts configured megabytes and keeps the tighter safety cap", () => {
    expect(mbToBytes(1)).toBe(1024 * 1024);
    expect(memberDocumentCapBytes(DEFAULT_HOSTED_LIMITS, SAFETY_DOCUMENT_BYTES)).toBe(
      mbToBytes(DEFAULT_HOSTED_LIMITS.maxDocumentMb),
    );
    expect(
      memberDocumentCapBytes(
        { ...DEFAULT_HOSTED_LIMITS, maxDocumentMb: 40 },
        SAFETY_DOCUMENT_BYTES,
      ),
    ).toBe(SAFETY_DOCUMENT_BYTES);
    expect(
      memberAttachmentCapBytes(
        { ...DEFAULT_HOSTED_LIMITS, maxAttachmentMb: 200 },
        SAFETY_UPLOAD_BYTES,
      ),
    ).toBe(SAFETY_UPLOAD_BYTES);
  });

  it("allows edits that do not grow a document past the previous size", () => {
    expect(allowsNoGrow(100, 100)).toBe(true);
    expect(allowsNoGrow(80, 100)).toBe(true);
    expect(allowsNoGrow(101, 100)).toBe(false);
  });

  it("reserves only thumbnail growth on replacement", () => {
    expect(growthBytes(120, 100)).toBe(20);
    expect(growthBytes(100, 100)).toBe(0);
    expect(growthBytes(80, 100)).toBe(0);
  });

  it("treats image MIME types as attachments", () => {
    expect(isImageMime("image/png")).toBe(true);
    expect(isImageMime("IMAGE/JPEG")).toBe(true);
    expect(isImageMime("text/plain")).toBe(false);
    expect(isImageMime(null)).toBe(false);
  });

  it("warns at 80 percent of the storage limit", () => {
    expect(storageWarningDue(799_999, 1_000_000)).toBe(false);
    expect(storageWarningDue(800_000, 1_000_000)).toBe(true);
    expect(storageWarningDue(1_000_000, 1_000_000)).toBe(true);
    expect(storageWarningDue(0, 0)).toBe(false);
  });
});
