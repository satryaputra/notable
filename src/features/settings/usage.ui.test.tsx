// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotesPreferencesProvider } from "@/features/editor/notes/preferences";
import { ThemeProvider } from "@/lib/theme";
import { SettingsPage } from "./SettingsPage";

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
    root.render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <NotesPreferencesProvider>
            <MemoryRouter initialEntries={["/settings"]}>{ui}</MemoryRouter>
          </NotesPreferencesProvider>
        </ThemeProvider>
      </QueryClientProvider>,
    );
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

const MB = 1024 * 1024;

describe("hosted Settings usage", () => {
  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
        onchange: null,
      }),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("shows storage, file and folder counts and explains Trash", async () => {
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
            usage: {
              storageBytes: Math.floor(MB * 1.5),
              fileCount: 12,
              folderCount: 3,
              limits: {
                maxStorageBytes: 100 * MB,
                maxFiles: 500,
                maxFolders: 100,
                maxDocumentBytes: 10 * MB,
                maxAttachmentBytes: 5 * MB,
              },
            },
          });
        }
        return json({ error: "missing" }, 404);
      }),
    );

    await render(<SettingsPage />);
    await waitForText("Storage");
    expect(container.textContent).toContain("1.5 MB of 100 MB");
    expect(container.textContent).toContain("12 of 500 files");
    expect(container.textContent).toContain("3 of 100 folders");
    expect(container.textContent).toMatch(/Trash uses space until/i);
  });

  it("hides usage on a self-hosted Settings page", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/config")) {
          return json({ mode: "self-hosted" });
        }
        if (url.includes("/api/me")) {
          return json({
            id: "admin",
            email: "admin@inkwell.com",
            firstName: "Admin",
            lastName: "",
            isAdmin: true,
            expiresAt: Date.now() + 60_000,
          });
        }
        return json({ error: "missing" }, 404);
      }),
    );

    await render(<SettingsPage />);
    await waitForText("Profile");
    expect(container.textContent).not.toMatch(/Usage/);
    expect(container.textContent).not.toMatch(/Trash uses space until/i);
  });
});
