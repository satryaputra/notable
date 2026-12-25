// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useShareRobots } from "./useShareRobots";

function ShareRobotsProbe() {
  useShareRobots();
  return null;
}

function robotsContent(): string | null {
  return document.querySelector('meta[name="robots"]')?.getAttribute("content") ?? null;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.head.innerHTML = "<title>Notable</title>";
  document.title = "Notable";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("useShareRobots", () => {
  it("removes the share-only noindex after a client-side visit", async () => {
    await act(async () => {
      root.render(<ShareRobotsProbe />);
    });
    expect(robotsContent()).toBe("noindex, nofollow");

    await act(async () => {
      root.render(null);
    });
    expect(robotsContent()).toBeNull();
  });

  it("removes the worker-injected noindex after a direct share load navigates away", async () => {
    const robots = document.createElement("meta");
    robots.setAttribute("name", "robots");
    robots.setAttribute("content", "noindex, nofollow");
    document.head.appendChild(robots);

    await act(async () => {
      root.render(<ShareRobotsProbe />);
    });
    expect(robotsContent()).toBe("noindex, nofollow");

    await act(async () => {
      root.render(null);
    });
    expect(document.querySelector('meta[name="robots"]')).toBeNull();
  });
});
