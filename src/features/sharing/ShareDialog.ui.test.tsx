// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shareListKey } from "@/lib/api/query-keys";
import { ShareDialog } from "./ShareDialog";

const { confirmDialogMock } = vi.hoisted(() => ({
  confirmDialogMock: vi.fn(async () => false),
}));

vi.mock("@/features/dialogs/dialogStore", () => ({
  confirmDialog: confirmDialogMock,
}));

const FILE_ID = "file-share-dialog-1";

const sharedState = {
  tokens: [
    {
      token: "tok_live_share_dialog",
      targetType: "file" as const,
      targetId: FILE_ID,
      permission: "read" as const,
      allowDownload: true,
      label: "primary",
      createdAt: Date.now(),
      expiresAt: null,
      lastAccessedAt: null,
    },
  ],
  access: "share" as const,
  inherited: [],
  canMakePrivate: true,
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function pageText() {
  return document.body.textContent ?? "";
}

function accessButtons() {
  return [...document.body.querySelectorAll("button")].filter((el) => {
    const text = el.textContent ?? "";
    return (
      text.includes("Only you can open this item") || text.includes("Anyone with the link can view")
    );
  });
}

function accessChoice(name: "Private" | "Share" | "Public") {
  return [...document.body.querySelectorAll("button")].find((el) =>
    (el.textContent ?? "").startsWith(name),
  );
}

function writeCalls(mock: ReturnType<typeof vi.fn>) {
  return mock.mock.calls.filter(([, init]) => {
    const method = (init as RequestInit | undefined)?.method ?? "GET";
    return method !== "GET";
  });
}

function hasRetry() {
  return [...document.body.querySelectorAll("button")].some((el) =>
    (el.textContent ?? "").includes("Retry"),
  );
}

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let accessStatus: number;
let accessBody: unknown;

async function render(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>{ui}</MemoryRouter>
      </QueryClientProvider>,
    );
  });
  return client;
}

async function waitFor(predicate: () => boolean, label: string) {
  const started = Date.now();
  while (Date.now() - started < 2000) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  throw new Error(`timeout waiting for ${label}\n${pageText()}`);
}

describe("ShareDialog access query", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    accessStatus = 500;
    accessBody = { error: "share access unavailable" };
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "self-hosted",
          hostedDomain: null,
          registrationEnabled: false,
        });
      }
      if (url.includes(`/api/files/${FILE_ID}/shares`)) {
        return json(accessBody, accessStatus);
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

  it("shows retry and hides access actions when the access request fails", async () => {
    await render(
      <ShareDialog
        open
        onOpenChange={() => undefined}
        targetType="file"
        targetId={FILE_ID}
        targetName="Failed note"
      />,
    );
    await waitFor(() => hasRetry(), "retry after failed access");
    expect(pageText()).toMatch(/could not load sharing/i);
    expect(accessButtons()).toHaveLength(0);
    expect(pageText()).not.toContain("Copy link");
  });

  it("gates access actions on a stale error until retry succeeds", async () => {
    accessStatus = 200;
    accessBody = sharedState;
    const client = await render(
      <ShareDialog
        open
        onOpenChange={() => undefined}
        targetType="file"
        targetId={FILE_ID}
        targetName="Shared note"
      />,
    );
    await waitFor(() => pageText().includes("Copy link"), "share controls");
    expect(accessButtons().length).toBeGreaterThan(0);

    accessStatus = 500;
    accessBody = { error: "share access unavailable" };
    await act(async () => {
      await client.invalidateQueries({ queryKey: [...shareListKey("file", FILE_ID), "access"] });
    });
    await waitFor(() => hasRetry(), "retry after stale access error");
    expect(accessButtons()).toHaveLength(0);
    expect(pageText()).not.toContain("Copy link");

    accessStatus = 200;
    accessBody = sharedState;
    const retry = [...document.body.querySelectorAll("button")].find((el) =>
      (el.textContent ?? "").includes("Retry"),
    );
    expect(retry).toBeTruthy();
    await act(async () => {
      retry?.click();
    });
    await waitFor(() => pageText().includes("Copy link"), "share controls after retry");
    expect(accessButtons().length).toBeGreaterThan(0);
    expect(hasRetry()).toBe(false);
  });
});

describe("ShareDialog hosted Public choice", () => {
  beforeEach(() => {
    confirmDialogMock.mockReset();
    confirmDialogMock.mockResolvedValue(false);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: false,
          clerkPublishableKey: null,
        });
      }
      if (url.includes(`/api/files/${FILE_ID}/shares`)) {
        return json({
          tokens: [],
          access: "public",
          inherited: [],
          canMakePrivate: true,
          publication: {
            slug: "meeting-notes",
            allowDownload: true,
            canonicalPath: "/alice-notes/meeting-notes",
            source: "direct",
          },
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

  it("shows Public controls for a hosted Note", async () => {
    await render(
      <ShareDialog
        open
        onOpenChange={() => undefined}
        targetType="file"
        targetId={FILE_ID}
        targetName="Meeting notes"
        targetKind="notes"
      />,
    );
    await waitFor(() => pageText().includes("View public page"), "public controls");
    expect(pageText()).toContain("Public");
    expect(pageText()).toContain("Copy link");
    expect(pageText()).toContain("Allow downloads");
    expect(pageText()).toContain("/alice-notes/meeting-notes");
    expect(document.querySelector('[aria-label="Public slug"]')).toBeTruthy();
  });

  it("offers the Public choice for a Private hosted Whiteboard", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: false,
          clerkPublishableKey: null,
        });
      }
      if (url.includes(`/api/files/${FILE_ID}/shares`)) {
        return json({
          tokens: [],
          access: "private",
          inherited: [],
          canMakePrivate: true,
          publication: null,
        });
      }
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <ShareDialog
        open
        onOpenChange={() => undefined}
        targetType="file"
        targetId={FILE_ID}
        targetName="Architecture sketch"
        targetKind="excalidraw"
      />,
    );
    await waitFor(() => pageText().includes("Anyone can read"), "whiteboard public choice");
    expect(pageText()).toContain("Public");
  });

  it("offers the Public choice for a Private hosted Diagram", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: false,
          clerkPublishableKey: null,
        });
      }
      if (url.includes(`/api/files/${FILE_ID}/shares`)) {
        return json({
          tokens: [],
          access: "private",
          inherited: [],
          canMakePrivate: true,
          publication: null,
        });
      }
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <ShareDialog
        open
        onOpenChange={() => undefined}
        targetType="file"
        targetId={FILE_ID}
        targetName="Service map"
        targetKind="drawio"
      />,
    );
    await waitFor(() => pageText().includes("Anyone can read"), "diagram public choice");
    expect(pageText()).toContain("Public");
  });

  it("presents inherited Public with publication null as Public and gates URL actions", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: false,
          clerkPublishableKey: null,
        });
      }
      if (url.includes(`/api/files/${FILE_ID}/shares`)) {
        return json({
          tokens: [],
          access: "public",
          inherited: [],
          canMakePrivate: false,
          publication: null,
        });
      }
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <ShareDialog
        open
        onOpenChange={() => undefined}
        targetType="file"
        targetId={FILE_ID}
        targetName="Nested board"
        targetKind="excalidraw"
      />,
    );
    await waitFor(
      () => pageText().includes("public through a parent folder"),
      "inherited public explanation",
    );
    expect(accessChoice("Public")?.getAttribute("aria-pressed")).toBe("true");
    expect(accessChoice("Private")?.getAttribute("aria-pressed")).toBe("false");
    expect(accessChoice("Share")?.getAttribute("aria-pressed")).toBe("false");
    expect(pageText()).toContain("All public files →");
    expect(pageText()).not.toContain("Public slug");
    expect(pageText()).not.toContain("View public page");
    expect(pageText()).not.toContain("Copy link");
    expect(pageText()).not.toContain("Allow downloads");

    for (const choice of ["Private", "Share", "Public"] as const) {
      await act(async () => {
        accessChoice(choice)?.click();
      });
    }
    expect(confirmDialogMock).not.toHaveBeenCalled();
    expect(writeCalls(fetchMock)).toHaveLength(0);
  });

  it("warns that the public URL stops working before switching a direct publication to Share", async () => {
    await render(
      <ShareDialog
        open
        onOpenChange={() => undefined}
        targetType="file"
        targetId={FILE_ID}
        targetName="Meeting notes"
        targetKind="notes"
      />,
    );
    await waitFor(() => pageText().includes("View public page"), "public controls");
    await act(async () => {
      accessChoice("Share")?.click();
    });
    expect(confirmDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "The public URL stops working. A new share link is created.",
      }),
    );
    expect(writeCalls(fetchMock)).toHaveLength(0);
  });
});
