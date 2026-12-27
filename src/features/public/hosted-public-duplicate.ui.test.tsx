// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/app/App";
import { HostedAuthGate } from "@/app/providers";
import { Toaster } from "@/components/ui/sonner";
import { ThemeProvider } from "@/lib/theme";

const clerkAuth = {
  isLoaded: true,
  isSignedIn: true,
  userId: "user_bob" as string | null,
};

vi.mock("@clerk/react", () => ({
  ClerkProvider: ({ children }: { children: ReactNode }) => children,
  AuthenticateWithRedirectCallback: () => null,
  HandleSSOCallback: () => null,
  SignUp: () => null,
  useAuth: () => clerkAuth,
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

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let publicItem: Record<string, unknown>;
let duplicateStatus: number;
let duplicateBody: unknown;
let calls: Array<{ url: string; init?: RequestInit }>;

const memberMe = {
  id: "user-bob",
  email: "bob@hosted.test",
  firstName: "Bob",
  lastName: "Notes",
  isAdmin: false,
  expiresAt: Date.now() + 60_000,
  username: "bob-notes",
  onboardingComplete: true,
  capabilities: { htmlSites: false, genericUploads: false },
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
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
            <LocationProbe />
            <Toaster position="bottom-right" />
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    );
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

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
}

describe("hosted public reader duplication", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    calls = [];
    clerkAuth.isLoaded = true;
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_bob";
    duplicateStatus = 200;
    duplicateBody = { files: [{ id: "copy-1", name: "Receipt runbook (copy)" }], folders: [] };
    publicItem = {
      username: "alice-notes",
      avatarUrl: "https://avatars.githubusercontent.com/u/2201",
      slug: "receipt-runbook",
      name: "Receipt runbook",
      type: "file",
      kind: "notes",
      canonicalPath: "/alice-notes/receipt-runbook",
      allowDownload: true,
      updatedAt: Date.now(),
      markdownHtml: "<h1>Receipt runbook</h1>",
      markdownSource: "# Receipt runbook\n\nHello public readers.",
      whiteboard: null,
      diagramXml: null,
      breadcrumbs: [],
      items: [],
      parentPath: null,
      mime: null,
      sizeBytes: 503,
      siteEntry: null,
    };
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) {
        return clerkAuth.isSignedIn ? json(memberMe) : json({ error: "not authenticated" }, 401);
      }
      if (url.endsWith("/duplicate")) return json(duplicateBody, duplicateStatus);
      if (url.includes("/items/")) return json(publicItem);
      return json({ error: "unexpected" }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    toast.dismiss();
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("offers Duplicate to my workspace only to signed-in members for eligible downloadable files", async () => {
    await render("/alice-notes/receipt-runbook");
    await waitForText("Receipt runbook");
    await settle();
    expect(container.textContent).toContain("Duplicate to my workspace");

    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Duplicate to my workspace"),
    );
    expect(button).toBeDefined();
    expect(button?.disabled).toBe(false);
  });

  it("hides Duplicate for guests, disabled downloads and unsupported kinds", async () => {
    clerkAuth.isSignedIn = false;
    clerkAuth.userId = null;
    await render("/alice-notes/receipt-runbook");
    await waitForText("Receipt runbook");
    expect(container.textContent).not.toContain("Duplicate to my workspace");
  });

  it("hides Duplicate when downloads are disabled or the source is unsupported", async () => {
    publicItem = { ...publicItem, allowDownload: false };
    await render("/alice-notes/receipt-runbook");
    await waitForText("Receipt runbook");
    expect(container.textContent).not.toContain("Duplicate to my workspace");
  });

  it("rechecks permissions at action time and opens the new private copy", async () => {
    await render("/alice-notes/receipt-runbook");
    await waitForText("Duplicate to my workspace");
    await settle();
    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Duplicate to my workspace"),
    );
    await act(async () => {
      button?.click();
    });
    await settle();
    const recheck = calls.find(
      (call) =>
        call.url === "/api/public/alice-notes/items/receipt-runbook" &&
        call.init?.cache === "no-store",
    );
    const post = calls.find((call) =>
      String(call.url).endsWith("/api/public/alice-notes/items/receipt-runbook/duplicate"),
    );
    expect(recheck).toBeDefined();
    expect(post?.init?.method).toBe("POST");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/f/copy-1");
  });

  it("stays on the public page when the action-time recheck denies duplication", async () => {
    duplicateStatus = 403;
    duplicateBody = { error: "Downloads are disabled for this item" };
    await render("/alice-notes/receipt-runbook");
    await waitForText("Duplicate to my workspace");
    await settle();
    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Duplicate to my workspace"),
    );
    await act(async () => {
      button?.click();
    });
    await settle();
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
      "/alice-notes/receipt-runbook",
    );
    expect(container.textContent).toContain("Downloads are disabled for this item");
  });
});
