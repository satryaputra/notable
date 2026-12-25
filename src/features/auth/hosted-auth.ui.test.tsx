// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClerkHostedProvider } from "@/app/ClerkHostedProvider";
import { keys } from "@/lib/api/query-keys";
import { LoginPage } from "./LoginPage";

const clerkAuth = {
  isLoaded: true,
  isSignedIn: false,
  userId: null as string | null,
};
const authenticateWithRedirect = vi.fn(async () => undefined);
const clerkSignOut = vi.fn(async () => undefined);

vi.mock("@clerk/react", () => ({
  ClerkProvider: ({ children }: { children: ReactNode }) => children,
  AuthenticateWithRedirectCallback: () => null,
  useAuth: () => clerkAuth,
  useClerk: () => ({ signOut: clerkSignOut }),
}));

vi.mock("@clerk/react/legacy", () => ({
  useSignIn: () => ({
    isLoaded: true,
    signIn: { authenticateWithRedirect },
  }),
}));

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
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

async function render(ui: ReactNode, path = "/login") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          {ui}
          <LocationProbe />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  return client;
}

async function waitForText(text: string) {
  const started = Date.now();
  while (Date.now() - started < 2000) {
    if (container.textContent?.includes(text)) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  throw new Error(`missing text: ${text}\n${container.textContent}`);
}

describe("hosted GitHub login UI", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    clerkAuth.isLoaded = true;
    clerkAuth.isSignedIn = false;
    clerkAuth.userId = null;
    authenticateWithRedirect.mockClear();
    clerkSignOut.mockClear();
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: false,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      return json({ error: "unexpected" }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("shows only Continue with GitHub and keeps a canceled page usable", async () => {
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </ClerkHostedProvider>,
      "/login?canceled=1",
    );
    await waitForText("Continue with GitHub");
    expect(container.textContent).toContain("GitHub sign-in was canceled");
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.querySelector('input[type="email"]')).toBeNull();

    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Continue with GitHub"),
    );
    expect(button).toBeTruthy();
    await act(async () => {
      button?.click();
    });
    expect(authenticateWithRedirect).toHaveBeenCalledWith(
      expect.objectContaining({
        strategy: "oauth_github",
        redirectUrlComplete: "/dashboard",
      }),
    );
  });

  it("returns a signed-in linked member to /dashboard or a safe internal destination", async () => {
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_alice";
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: false,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) {
        return json({
          id: "user-alice-hosted",
          email: "alice@hosted.test",
          firstName: "Alice",
          lastName: "Notes",
          isAdmin: false,
          expiresAt: Date.now() + 60_000,
        });
      }
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/dashboard" element={<div>Dashboard home</div>} />
          <Route path="/files/starred" element={<div>Starred files</div>} />
        </Routes>
      </ClerkHostedProvider>,
      "/login?next=/files/starred",
    );
    await waitForText("Starred files");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/files/starred");
  });

  it("rejects an open redirect after hosted sign-in", async () => {
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_alice";
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: false,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) {
        return json({
          id: "user-alice-hosted",
          email: "alice@hosted.test",
          firstName: "Alice",
          lastName: "Notes",
          isAdmin: false,
          expiresAt: Date.now() + 60_000,
        });
      }
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/dashboard" element={<div>Dashboard home</div>} />
        </Routes>
      </ClerkHostedProvider>,
      "/login?next=https://evil.example",
    );
    await waitForText("Dashboard home");
  });
});

describe("self-hosted password login regression", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "self-hosted",
          hostedDomain: null,
          registrationEnabled: false,
        });
      }
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      return json({ error: "unexpected" }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("keeps email and password sign-in and never starts Clerk", async () => {
    await render(
      <Routes>
        <Route path="/login" element={<LoginPage />} />
      </Routes>,
    );
    await waitForText("Welcome back");
    expect(container.querySelector('input[type="email"]')).toBeTruthy();
    expect(container.querySelector('input[type="password"]')).toBeTruthy();
    expect(container.textContent).not.toContain("Continue with GitHub");
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("clerk"))).toBe(false);
  });
});

describe("hosted private state", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("clears private query data when the Clerk account changes", async () => {
    clerkAuth.isLoaded = true;
    clerkAuth.userId = "user_alice";
    const client = await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <div>workspace</div>
      </ClerkHostedProvider>,
    );
    client.setQueryData(keys.me, { id: "user-alice-hosted", email: "alice@hosted.test" });
    client.setQueryData(keys.files.all, [{ id: "file-private" }]);

    clerkAuth.userId = "user_bob";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
              <div>workspace</div>
            </ClerkHostedProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(client.getQueryData(keys.files.all)).toBeUndefined();
    expect(client.getQueryData(keys.me)).toBeUndefined();
  });
});
