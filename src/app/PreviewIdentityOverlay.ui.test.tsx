// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PreviewIdentityOverlay } from "./PreviewIdentityOverlay";

const SHA = "517d1d6f9a0b1c2d3e4f5061728394a5b6c7d8e9";
const ORIGIN = "https://pr-42.notable-preview.satryaputra.com";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.head.innerHTML = '<title>Notable</title><meta name="robots" content="index">';
  document.title = "Notable";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("PreviewIdentityOverlay", () => {
  it("renders a compact accessible PR link and prefixes the tab title on a valid preview origin", async () => {
    await act(async () => {
      root.render(<PreviewIdentityOverlay origin={ORIGIN} sha={SHA} />);
    });

    const link = container.querySelector("a[data-preview-badge='true']");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("https://github.com/satryaputra/notable/pull/42");
    expect(link?.textContent?.trim()).toBe("Preview · PR #42 · 517d1d6");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
    expect(link?.getAttribute("aria-label")).toContain("Preview · PR #42 · 517d1d6");
    expect(document.title).toBe("[PR #42] Notable");
  });

  it("removes a stale worker badge so only the React badge is shown", async () => {
    const workerBadge = document.createElement("a");
    workerBadge.setAttribute("data-preview-badge", "true");
    workerBadge.setAttribute("data-preview-source", "worker");
    document.body.appendChild(workerBadge);

    await act(async () => {
      root.render(<PreviewIdentityOverlay origin={ORIGIN} sha={SHA} />);
    });

    const badges = document.querySelectorAll("a[data-preview-badge='true']");
    expect(badges).toHaveLength(1);
    expect(badges[0].getAttribute("data-preview-source")).toBe("react");
  });

  it("keeps the [PR #N] title prefix even when another effect rewrites document.title", async () => {
    await act(async () => {
      root.render(<PreviewIdentityOverlay origin={ORIGIN} sha={SHA} />);
    });

    await act(async () => {
      document.title = "Shared note";
    });
    expect(document.title).toBe("[PR #42] Shared note");
  });

  it.each([
    ["production", "https://notable.satryaputra.com", SHA],
    ["invalid SHA", ORIGIN, "short-sha"],
    ["missing SHA", ORIGIN, undefined],
    ["unversioned preview domain", "https://notable-preview.satryaputra.com", SHA],
  ])("renders no preview chrome on %s", async (_label, origin, sha) => {
    await act(async () => {
      root.render(<PreviewIdentityOverlay origin={origin} sha={sha} />);
    });
    expect(container.querySelector("a[data-preview-badge='true']")).toBeNull();
    expect(document.title).toBe("Notable");
  });
});
