import { describe, expect, it } from "vitest";
import { authorizedVisitorPayload } from "./visitorShareAuth";

const mountedAt = 1_000;
const cached = { title: "cached share payload" };

describe("authorizedVisitorPayload", () => {
  it("hides a previously authorized payload while revalidation is in flight", () => {
    expect(
      authorizedVisitorPayload(
        {
          data: cached,
          dataUpdatedAt: 1_500,
          isFetching: true,
          isError: false,
        },
        mountedAt,
      ),
    ).toBeNull();
  });

  it("returns the payload after a successful check from this mount", () => {
    expect(
      authorizedVisitorPayload(
        {
          data: cached,
          dataUpdatedAt: 1_500,
          isFetching: false,
          isError: false,
        },
        mountedAt,
      ),
    ).toBe(cached);
  });

  it("hides a payload fetched before this mount", () => {
    expect(
      authorizedVisitorPayload(
        {
          data: cached,
          dataUpdatedAt: 900,
          isFetching: false,
          isError: false,
        },
        mountedAt,
      ),
    ).toBeNull();
  });

  it("hides the payload after authorization fails", () => {
    expect(
      authorizedVisitorPayload(
        {
          data: cached,
          dataUpdatedAt: 1_500,
          isFetching: false,
          isError: true,
        },
        mountedAt,
      ),
    ).toBeNull();
  });

  it("returns null when no payload is available yet", () => {
    expect(
      authorizedVisitorPayload(
        {
          data: undefined,
          dataUpdatedAt: 0,
          isFetching: true,
          isError: false,
        },
        mountedAt,
      ),
    ).toBeNull();
  });
});
