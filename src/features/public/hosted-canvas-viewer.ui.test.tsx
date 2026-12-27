// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/app/App";
import { HostedAuthGate } from "@/app/providers";
import { ThemeProvider } from "@/lib/theme";

vi.mock("@excalidraw/excalidraw", () => ({
  Excalidraw: () => <div data-testid="excalidraw-canvas" />,
}));

vi.mock("@clerk/react", () => ({
  ClerkProvider: ({ children }: { children: ReactNode }) => children,
  AuthenticateWithRedirectCallback: () => null,
  HandleSSOCallback: () => null,
  SignUp: () => null,
  useAuth: () => ({ isLoaded: true, isSignedIn: false, userId: null }),
  useClerk: () => ({ signOut: vi.fn(async () => undefined) }),
}));

vi.mock("@clerk/react/legacy", () => ({
  useSignIn: () => ({
    isLoaded: true,
    signIn: { authenticateWithRedirect: vi.fn(async () => undefined) },
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function waitForText(text: string) {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    if (document.body.textContent?.includes(text)) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  throw new Error(`missing text: ${text}\n${document.body.textContent}`);
}

async function render(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <MemoryRouter initialEntries={[path]}>
            <HostedAuthGate>
              <App />
            </HostedAuthGate>
            <Routes>
              <Route path="*" element={null} />
            </Routes>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });
}

describe("hosted public canvas viewers", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      if (url.includes("/api/public/alice-canvas/items/public-board")) {
        return json({
          username: "alice-canvas",
          avatarUrl: "https://avatars.githubusercontent.com/u/2281",
          slug: "public-board",
          name: "Public board",
          type: "file",
          kind: "excalidraw",
          canonicalPath: "/alice-canvas/public-board",
          allowDownload: true,
          updatedAt: Date.now(),
          markdownHtml: null,
          markdownSource: null,
          whiteboard: {
            elements: [{ id: "rect-public", type: "rectangle" }],
            appState: { viewBackgroundColor: "#ffffff" },
            files: {},
          },
          diagramXml: null,
        });
      }
      if (url.includes("/api/public/alice-canvas/items/public-diagram")) {
        return json({
          username: "alice-canvas",
          avatarUrl: "https://avatars.githubusercontent.com/u/2281",
          slug: "public-diagram",
          name: "Public diagram",
          type: "file",
          kind: "drawio",
          canonicalPath: "/alice-canvas/public-diagram",
          allowDownload: false,
          updatedAt: Date.now(),
          markdownHtml: null,
          markdownSource: null,
          whiteboard: null,
          diagramXml: '<mxfile host="Notable"><diagram name="Page-1"></diagram></mxfile>',
        });
      }
      if (url.includes("/api/public/alice-canvas/items/receipt-runbook")) {
        return json({
          username: "alice-canvas",
          avatarUrl: "https://avatars.githubusercontent.com/u/2281",
          slug: "receipt-runbook",
          name: "Receipt runbook",
          type: "file",
          kind: "notes",
          canonicalPath: "/alice-canvas/receipt-runbook",
          allowDownload: true,
          updatedAt: Date.now(),
          markdownSource: "# Receipt runbook\n\nHello public readers.",
          markdownHtml: "<h1>Receipt runbook</h1><p>Hello public readers.</p>",
        });
      }
      return json({ error: "unexpected" }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("shows a Whiteboard reader with author, copy, export and fullscreen, without an editor", async () => {
    await render("/alice-canvas/public-board");
    await waitForText("Public board");
    const started = Date.now();
    while (
      Date.now() - started < 4000 &&
      !container.querySelector('[data-testid="public-whiteboard-viewer"]')
    ) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    expect(container.textContent).toContain("alice-canvas");
    expect(container.textContent).toContain("Copy link");
    expect(container.textContent).toContain("Download");
    expect(container.querySelector('[data-testid="public-whiteboard-viewer"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Enter fullscreen"]')).toBeTruthy();
    expect(container.textContent).not.toContain("Try free");
    expect(container.querySelector('[data-testid="editor-library"]')).toBeNull();
    expect(container.textContent).not.toContain("Share");
  });

  it("shows a Diagram reader without download when exports are disabled", async () => {
    await render("/alice-canvas/public-diagram");
    await waitForText("Public diagram");
    const started = Date.now();
    while (
      Date.now() - started < 4000 &&
      !container.querySelector('[data-testid="public-diagram-viewer"]')
    ) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    expect(container.querySelector('[data-testid="public-diagram-viewer"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Enter fullscreen"]')).toBeTruthy();
    expect(container.textContent).toContain("Copy link");
    expect(
      [...container.querySelectorAll("button")].some((el) => el.textContent === "Download"),
    ).toBe(false);
    expect(container.textContent).not.toContain("Try free");
  });

  it("lets a visitor zoom a loaded Diagram while keeping it read-only", async () => {
    await render("/alice-canvas/public-diagram");
    await waitForText("Public diagram");
    const started = Date.now();
    while (Date.now() - started < 4000 && !container.querySelector("iframe")) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    const iframe = container.querySelector("iframe");
    if (!iframe?.contentWindow) throw new Error("diagram iframe missing");
    const win = iframe.contentWindow as Window & { editorUi?: unknown };
    let scale = 1;
    let enabled = true;
    win.editorUi = {
      editor: {
        graph: {
          setEnabled: (value: boolean) => {
            enabled = value;
          },
          zoomIn: () => {
            scale *= 1.2;
          },
          zoomOut: () => {
            scale /= 1.2;
          },
        },
      },
    };
    const post = vi.spyOn(win, "postMessage").mockImplementation(() => undefined);
    await act(async () => {
      for (const event of ["init", "load"]) {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: window.location.origin,
            source: win,
            data: JSON.stringify({ event }),
          }),
        );
      }
    });
    expect(enabled).toBe(false);
    expect(post).toHaveBeenCalled();
    const zoomIn = container.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]');
    const zoomOut = container.querySelector<HTMLButtonElement>('[aria-label="Zoom out"]');
    expect(zoomIn).toBeTruthy();
    expect(zoomOut).toBeTruthy();
    await act(async () => zoomIn?.click());
    expect(scale).toBeGreaterThan(1);
    await act(async () => zoomOut?.click());
    expect(scale).toBeCloseTo(1);
    expect(enabled).toBe(false);
  });

  it("keeps the published Note reader working", async () => {
    await render("/alice-canvas/receipt-runbook");
    await waitForText("Receipt runbook");
    expect(container.textContent).toContain("Hello public readers.");
    expect(container.textContent).toContain("Copy link");
    expect(container.querySelector('[data-testid="public-whiteboard-viewer"]')).toBeNull();
  });

  it("rechecks Note download permission before the keyboard export", async () => {
    await render("/alice-canvas/receipt-runbook");
    await waitForText("Receipt runbook");

    const itemPath = "/api/public/alice-canvas/items/receipt-runbook";
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === itemPath) {
        return json({
          username: "alice-canvas",
          avatarUrl: "https://avatars.githubusercontent.com/u/2281",
          slug: "receipt-runbook",
          name: "Receipt runbook",
          type: "file",
          kind: "notes",
          canonicalPath: "/alice-canvas/receipt-runbook",
          allowDownload: false,
          updatedAt: Date.now(),
          markdownSource: "# Receipt runbook\n\nHello public readers.",
          markdownHtml: "<h1>Receipt runbook</h1><p>Hello public readers.</p>",
        });
      }
      return json({ error: "unexpected" }, 500);
    });

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "KeyS",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(fetchMock).toHaveBeenLastCalledWith(itemPath, {
      credentials: "include",
      cache: "no-store",
    });
  });
});
