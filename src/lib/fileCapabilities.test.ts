import { describe, expect, it } from "vitest";
import { createTypesForCapabilities, hostedMemberRestrictionsApply } from "./fileCapabilities";
import { CREATE_TYPES } from "./fileKinds";

describe("hosted member file capabilities", () => {
  it("keeps the full create list for self-hosted users and the hosted Owner", () => {
    expect(hostedMemberRestrictionsApply({ mode: "self-hosted" }, { isAdmin: false })).toBe(false);
    expect(hostedMemberRestrictionsApply({ mode: "hosted" }, { isAdmin: true })).toBe(false);
    expect(createTypesForCapabilities(false).map((item) => item.kind)).toEqual(
      CREATE_TYPES.map((item) => item.kind),
    );
  });

  it("exposes only Note, Whiteboard and Diagram for a regular hosted member", () => {
    expect(hostedMemberRestrictionsApply({ mode: "hosted" }, { isAdmin: false })).toBe(true);
    expect(createTypesForCapabilities(true).map((item) => item.kind)).toEqual([
      "notes",
      "excalidraw",
      "drawio",
    ]);
  });
});
