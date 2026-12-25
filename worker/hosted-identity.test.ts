import { describe, expect, it } from "vitest";
import { isGithubProvider, OWNER_RESERVED_USERNAME } from "./hosted-identity";

describe("hosted GitHub provider identity", () => {
  it("accepts only the Clerk GitHub provider names", () => {
    expect(isGithubProvider("oauth_github")).toBe(true);
    expect(isGithubProvider("github")).toBe(true);
    expect(isGithubProvider("oauth_google")).toBe(false);
    expect(isGithubProvider("email")).toBe(false);
  });

  it("reserves the Owner public username independently of GitHub login", () => {
    expect(OWNER_RESERVED_USERNAME).toBe("satryaputra");
  });
});
