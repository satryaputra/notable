import { describe, expect, it } from "vitest";
import {
  defaultSignedInPath,
  isPublicVisitorPath,
  safeInternalPath,
  workspaceHomePath,
} from "./hosted-navigation";

describe("hosted return navigation", () => {
  it("sends hosted sign-in to /dashboard and keeps self-hosted Home at /", () => {
    expect(defaultSignedInPath("hosted")).toBe("/dashboard");
    expect(defaultSignedInPath("self-hosted")).toBe("/");
    expect(workspaceHomePath("hosted")).toBe("/dashboard");
    expect(workspaceHomePath("self-hosted")).toBe("/");
  });

  it("keeps a validated internal destination and rejects open redirects", () => {
    expect(safeInternalPath("/files/starred", "hosted")).toBe("/files/starred");
    expect(safeInternalPath("/f/abc?tab=1", "hosted")).toBe("/f/abc?tab=1");
    expect(safeInternalPath("/dashboard", "hosted")).toBe("/dashboard");
    expect(safeInternalPath("/", "hosted")).toBe("/dashboard");
    expect(safeInternalPath("https://evil.example", "hosted")).toBe("/dashboard");
    expect(safeInternalPath("//evil.example", "hosted")).toBe("/dashboard");
    expect(safeInternalPath("/login", "hosted")).toBe("/dashboard");
    expect(safeInternalPath("/invite/token", "hosted")).toBe("/dashboard");
    expect(safeInternalPath("\\windows", "hosted")).toBe("/dashboard");
    expect(safeInternalPath(null, "self-hosted")).toBe("/");
  });

  it("treats share links as public visitor routes", () => {
    expect(isPublicVisitorPath("/share/public-token")).toBe(true);
    expect(isPublicVisitorPath("/share/public-token/files/file-1")).toBe(true);
    expect(isPublicVisitorPath("/dashboard")).toBe(false);
    expect(isPublicVisitorPath("/login")).toBe(false);
    expect(isPublicVisitorPath("/public-sites/satryaputra/launch-site/sig/index.html")).toBe(true);
  });

  it("treats hosted profiles as public visitor routes and keeps self-hosted Home private", () => {
    expect(isPublicVisitorPath("/", "hosted")).toBe(true);
    expect(isPublicVisitorPath("/satryaputra", "hosted")).toBe(true);
    expect(isPublicVisitorPath("/alice-notes", "hosted")).toBe(true);
    expect(isPublicVisitorPath("/alice-notes/receipt-runbook", "hosted")).toBe(true);
    expect(isPublicVisitorPath("/drawio", "hosted")).toBe(false);
    expect(isPublicVisitorPath("/drawio/", "hosted")).toBe(false);
    expect(isPublicVisitorPath("/drawio/index.html", "hosted")).toBe(false);
    expect(isPublicVisitorPath("/drawio/assets/editor.js", "hosted")).toBe(false);
    expect(isPublicVisitorPath("/", "self-hosted")).toBe(false);
    expect(isPublicVisitorPath("/dashboard", "hosted")).toBe(false);
  });
});
