// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomePage } from "./HomePage";

let container: HTMLDivElement;
let root: Root;
const MB = 1024 * 1024;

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
        <MemoryRouter>{ui}</MemoryRouter>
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

function stubHostedUsage(storageBytes: number) {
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
            storageBytes,
            fileCount: 4,
            folderCount: 1,
            limits: {
              maxStorageBytes: MB,
              maxFiles: 500,
              maxFolders: 100,
              maxDocumentBytes: 10 * MB,
              maxAttachmentBytes: 5 * MB,
            },
          },
        });
      }
      if (url.includes("/api/files") || url.includes("/api/folders")) {
        return json(url.includes("/api/files") ? { files: [] } : { folders: [] });
      }
      return json({ error: "missing" }, 404);
    }),
  );
}

describe("hosted dashboard storage warning", () => {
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

  it("warns at 80 percent storage and explains how to reclaim space", async () => {
    stubHostedUsage(Math.ceil(MB * 0.8));
    await render(<HomePage />);
    await waitForText("80%");
    expect(container.textContent).toMatch(/Trash/i);
    expect(container.textContent).toMatch(/purge/i);
  });

  it("does not warn below 80 percent storage", async () => {
    stubHostedUsage(Math.floor(MB * 0.5));
    await render(<HomePage />);
    await waitForText("Member");
    expect(container.textContent).not.toMatch(/80%/);
  });
});
