// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickCreate } from "./QuickCreate";

let container: HTMLDivElement;
let root: Root;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function render(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () => {
    root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  });
}

async function waitForText(text: string) {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    if (container.textContent?.includes(text)) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  throw new Error(`missing text: ${text}\n${container.textContent}`);
}

describe("hosted member create chooser", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("hides HTML sites and generic uploads for a regular hosted member", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/config")) {
          return json({
            mode: "hosted",
            hostedDomain: "notable.example",
            registrationEnabled: false,
          });
        }
        if (url.includes("/api/me")) {
          return json({
            id: "member",
            email: "member@hosted.test",
            firstName: "Member",
            lastName: "",
            isAdmin: false,
            expiresAt: Date.now() + 60_000,
            capabilities: { htmlSites: false, genericUploads: false },
          });
        }
        return json({ error: "missing" }, 404);
      }),
    );

    await render(<QuickCreate />);
    await waitForText("Import");

    expect(container.textContent).toContain("Note");
    expect(container.textContent).toContain("Whiteboard");
    expect(container.textContent).toContain("Diagram");
    expect(container.textContent).toContain("Import");
    expect(container.textContent).not.toContain("HTML site");
    expect(container.textContent).not.toContain("Any file");
  });

  it("keeps HTML sites and generic uploads for the hosted Owner", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/config")) {
          return json({
            mode: "hosted",
            hostedDomain: "notable.example",
            registrationEnabled: false,
          });
        }
        if (url.includes("/api/me")) {
          return json({
            id: "owner",
            email: "owner@hosted.test",
            firstName: "Owner",
            lastName: "",
            isAdmin: true,
            expiresAt: Date.now() + 60_000,
            capabilities: { htmlSites: true, genericUploads: true },
          });
        }
        return json({ error: "missing" }, 404);
      }),
    );

    await render(<QuickCreate />);
    await waitForText("HTML site");

    expect(container.textContent).toContain("HTML site");
    expect(container.textContent).toContain("Upload");
    expect(container.textContent).toContain("Any file");
  });
});
