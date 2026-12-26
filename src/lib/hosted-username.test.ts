import { describe, expect, it } from "vitest";
import { HOSTED_RESERVED_USERNAMES as workerReserved } from "../../worker/hosted-username";
import {
  HOSTED_RESERVED_USERNAMES,
  hostedUsernameIssue,
  normalizeHostedUsername,
} from "./hosted-username";

describe("hosted username client rules", () => {
  it("rejects non-ASCII before lowercasing so the Kelvin sign cannot fold to k", () => {
    expect("\u212A".toLowerCase()).toBe("k");
    expect(hostedUsernameIssue("\u212A")).toBe("Use 1–39 letters, numbers, or single hyphens.");
    expect(hostedUsernameIssue("ali\u212Ae")).toBe("Use 1–39 letters, numbers, or single hyphens.");
    expect(normalizeHostedUsername("\u212A")).not.toBe("k");
  });

  it("keeps reserved names aligned with the Worker", () => {
    expect([...HOSTED_RESERVED_USERNAMES].sort()).toEqual([...workerReserved].sort());
  });
});
