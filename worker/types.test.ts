import { describe, expect, it } from "vitest";
import { asReadOnlyShare, rowToSharePublic, type ShareRow } from "./types";

const legacyWriteRow: ShareRow = {
  token: "legacy-token",
  owner: "owner-1",
  target_type: "file",
  target_id: "file-1",
  permission: "write",
  allow_download: false,
  label: "Legacy link",
  created_at: 1_000,
  expires_at: 2_000,
  revoked_at: null,
  last_accessed_at: null,
};

describe("read-only share policy", () => {
  it("normalizes legacy write grants to read while preserving link settings", () => {
    const normalized = asReadOnlyShare(legacyWriteRow);
    expect(normalized.permission).toBe("read");
    expect(normalized.token).toBe("legacy-token");
    expect(normalized.expires_at).toBe(2_000);
    expect(normalized.allow_download).toBe(false);
  });

  it("never exposes a write permission through the public share shape", () => {
    const publicShare = rowToSharePublic(legacyWriteRow, "Note");
    expect(publicShare.permission).toBe("read");
    expect(publicShare.token).toBe("legacy-token");
    expect(publicShare.expiresAt).toBe(2_000);
    expect(publicShare.allowDownload).toBe(false);
    expect(publicShare.targetName).toBe("Note");
  });
});
