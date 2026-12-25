// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FolderSharePayload } from "@/lib/api/client";
import SharedFolderPage from "./SharedFolderPage";

const toastError = vi.fn();

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => toastError(...args),
    loading: vi.fn(() => "zip"),
    success: vi.fn(),
  },
}));

function folderPayload(): FolderSharePayload {
  return {
    share: {
      token: "folder-token",
      permission: "read",
      allowDownload: true,
      label: null,
      sharedBy: null,
      expiresAt: null,
    },
    root: {
      id: "root",
      parentId: null,
      name: "Shared folder",
      tags: [],
      fileCount: 0,
      subfolderCount: 0,
      previews: [],
      activeShareCount: 0,
      starredAt: null,
      icon: null,
      color: null,
      description: null,
      status: null,
      pinnedAt: null,
      createdAt: 1,
      updatedAt: 1,
    },
    folders: [],
    files: [],
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let container: HTMLDivElement;
let root: Root;

async function render(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/share/folder-token"]}>
          <Routes>
            <Route path="/share/:token" element={ui} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

function downloadButton(): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((el) =>
    el.textContent?.includes("Download all"),
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  toastError.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({ mode: "self-hosted", hostedDomain: null, registrationEnabled: false });
      }
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      return json({ error: "unexpected" }, 500);
    }),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("SharedFolderPage download permission check", () => {
  it("keeps Download all and reports a verification error when the recheck fails", async () => {
    await render(<SharedFolderPage preloaded={folderPayload()} />);
    expect(downloadButton()).toBeTruthy();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/share/folder-token")) {
          throw new TypeError("Failed to fetch");
        }
        if (url.includes("/api/config")) {
          return json({ mode: "self-hosted", hostedDomain: null, registrationEnabled: false });
        }
        if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
        return json({ error: "unexpected" }, 500);
      }),
    );

    await act(async () => {
      downloadButton()?.click();
    });

    expect(toastError).toHaveBeenCalled();
    const message = String(toastError.mock.calls[0]?.[0] ?? "");
    expect(message.toLowerCase()).not.toContain("downloads are disabled");
    expect(message.length).toBeGreaterThan(0);
    expect(downloadButton()).toBeTruthy();
  });

  it("hides Download all when the share currently disables downloads", async () => {
    await render(<SharedFolderPage preloaded={folderPayload()} />);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/share/folder-token")) {
          return new Response(
            JSON.stringify({
              ...folderPayload(),
              share: { ...folderPayload().share, allowDownload: false },
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-share-target-type": "folder",
                "x-share-allow-download": "0",
              },
            },
          );
        }
        if (url.includes("/api/config")) {
          return json({ mode: "self-hosted", hostedDomain: null, registrationEnabled: false });
        }
        if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
        return json({ error: "unexpected" }, 500);
      }),
    );

    await act(async () => {
      downloadButton()?.click();
    });

    expect(toastError).toHaveBeenCalledWith("Downloads are disabled for this share");
    expect(downloadButton()).toBeUndefined();
  });
});
