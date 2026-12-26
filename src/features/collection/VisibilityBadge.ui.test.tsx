// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VisibilityBadge } from "./VisibilityBadge";

let container: HTMLDivElement;
let root: Root;

async function render(access: "private" | "share" | "public", grantingFolder?: string) {
  await act(async () => {
    root.render(<VisibilityBadge access={access} grantingFolder={grantingFolder} />);
  });
}

describe("item visibility badge", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("does not display a badge for Private items", async () => {
    await render("private");
    expect(container.querySelector("[data-visibility-badge]")).toBeNull();
  });

  it("labels Share with an accessible link tooltip", async () => {
    await render("share");
    expect(
      container.querySelector('[aria-label="Share; anyone with the link can view"]'),
    ).toBeTruthy();
    expect(container.querySelector('[data-visibility-badge="share"]')).toBeTruthy();
  });

  it("identifies the granting folder in the accessible Public explanation", async () => {
    await render("public", "Published collection");
    expect(
      container.querySelector(
        '[aria-label="Public; inherited from Published collection, which grants public access"]',
      ),
    ).toBeTruthy();
    expect(container.querySelector('[data-visibility-badge="public"]')).toBeTruthy();
  });

  it("identifies the granting folder for an inherited Share link", async () => {
    await render("share", "Shared collection");
    expect(
      container.querySelector(
        '[aria-label="Share; inherited from Shared collection, which grants link access"]',
      ),
    ).toBeTruthy();
    expect(container.querySelector('[data-visibility-badge="share"]')).toBeTruthy();
  });
});
