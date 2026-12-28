// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/app/App";
import { ClerkHostedProvider } from "@/app/ClerkHostedProvider";
import { HostedAuthGate } from "@/app/providers";
import { SidebarUserMenu } from "@/components/shell/SidebarUserMenu";
import { FilesTabs } from "@/features/pages/FilesPage";
import { PublicTab } from "@/features/sharing/PublicPage";
import { ThemeProvider } from "@/lib/theme";

const clerkAuth = {
  isLoaded: true,
  isSignedIn: false,
  userId: null as string | null,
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

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setDarkTheme() {
  const store = new Map([["inkwell:theme", "dark"]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
    key: () => store.keys().next().value ?? null,
    get length() {
      return store.size;
    },
  });
}

async function render(ui: ReactNode, path = "/") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <MemoryRouter key={path} initialEntries={[path]}>
            {ui}
            <LocationProbe />
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });
  return client;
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

const ownerProfile = {
  username: "satryaputra",
  avatarUrl: "https://avatars.githubusercontent.com/u/9001",
  canonicalPath: "/satryaputra",
  items: [],
};

const aliceProfile = {
  username: "alice-notes",
  avatarUrl: "https://avatars.githubusercontent.com/u/2001",
  canonicalPath: "/alice-notes",
  items: [
    {
      type: "folder",
      name: "Incident runbooks",
      slug: "incident-runbooks",
      kind: "folder",
      sizeBytes: null,
      itemCount: 2,
      updatedAt: Date.now(),
      previewUrl: null,
    },
    {
      type: "file",
      name: "Receipt runbook",
      slug: "receipt-runbook",
      kind: "notes",
      sizeBytes: 503,
      itemCount: null,
      updatedAt: Date.now(),
      previewUrl: null,
    },
  ],
};

const incompleteMe = {
  id: "user-new-hosted",
  email: "hosted.4001@users.noreply.notable.invalid",
  firstName: "New-Member",
  lastName: "",
  isAdmin: false,
  expiresAt: Date.now() + 60_000,
  username: null,
  onboardingComplete: false,
  suggestedUsername: "new-member",
  avatarUrl: "https://avatars.githubusercontent.test/u/4001",
  githubLogin: "New-Member",
};

const memberMe = {
  id: "user-alice",
  email: "alice@hosted.test",
  firstName: "Alice",
  lastName: "Notes",
  isAdmin: false,
  expiresAt: Date.now() + 60_000,
  username: "alice-notes",
  onboardingComplete: true,
  avatarUrl: "https://avatars.githubusercontent.test/u/2001",
};

describe("hosted public profile UI", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    clerkAuth.isLoaded = true;
    clerkAuth.isSignedIn = false;
    clerkAuth.userId = null;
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
      if (url === "/api/public" || url.endsWith("/api/public")) return json(ownerProfile);
      if (url.includes("/api/public/satryaputra")) return json(ownerProfile);
      if (url.includes("/api/public/home")) {
        return json({
          username: "home",
          avatarUrl: "https://avatars.githubusercontent.com/u/2004",
          canonicalPath: "/home",
          items: [],
        });
      }
      if (url.includes("/api/public/alice-notes/items/receipt-runbook")) {
        return json({
          username: "alice-notes",
          avatarUrl: aliceProfile.avatarUrl,
          slug: "receipt-runbook",
          name: "Receipt runbook",
          type: "file",
          kind: "notes",
          canonicalPath: "/alice-notes/receipt-runbook",
          allowDownload: true,
          updatedAt: Date.now(),
          markdownSource: "# Receipt runbook\n\nHello public readers.",
          markdownHtml: "<h1>Receipt runbook</h1><p>Hello public readers.</p>",
        });
      }
      if (url.includes("/api/public/alice-notes")) return json(aliceProfile);
      if (url.includes("/api/public/missing-user")) {
        return json({ error: "This page is unavailable" }, 404);
      }
      return json({ error: "unexpected" }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.documentElement.classList.remove("dark", "light");
    document.getElementById("ssr-landing")?.remove();
    vi.unstubAllGlobals();
  });

  it("shows hosted Files tabs in the required order", async () => {
    await render(<FilesTabs active="public" hosted />);
    expect([...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
      "All files",
      "Starred",
      "Shared",
      "Public",
      "Trash",
    ]);
  });

  it("shows the Owner public profile on the hosted home page for guests", async () => {
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("satryaputra's public files");
    expect(container.textContent).toContain("No public files yet.");
    expect(container.textContent).toContain("Try free");
    expect(container.textContent).toContain("Self hosted");
    expect(container.textContent).not.toContain("View architecture");
    expect(container.querySelector('a[href="#architecture"]')).toBeNull();
    expect(
      container.querySelector('[aria-label^="Notable runs on Cloudflare Workers"]'),
    ).not.toBeNull();
    expect(container.querySelector('svg[aria-label="Cloudflare"]')).not.toBeNull();
    expect(container.textContent).toContain("Sign in");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/");
    expect(fetchMock.mock.calls.some((call) => String(call[0]) === "/api/public")).toBe(true);
  });

  it("keeps the Cloudflare wordmark above the diagram and the layout controls in the collection header", async () => {
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("satryaputra's public files");
    const diagram = container.querySelector('[aria-label^="Notable runs on Cloudflare Workers"]');
    const wordmark = container.querySelector('svg[aria-label="Cloudflare"]');
    expect(diagram).not.toBeNull();
    expect(wordmark).not.toBeNull();
    expect(diagram?.contains(wordmark ?? null)).toBe(false);
    expect(diagram?.querySelector("rect[stroke-dasharray]")).not.toBeNull();
    const header = container.querySelector("main h2")?.parentElement?.parentElement;
    const toggle = header?.querySelector('button[aria-label="Grid view"]');
    expect(toggle).not.toBeNull();
    expect(header?.querySelector('button[aria-label="List view"]')).not.toBeNull();
    expect(header?.querySelector("a[href='/files/public']")).toBeNull();
  });

  it("uses foreground monochrome hero marks and a clearly distinct selected view in dark mode", async () => {
    setDarkTheme();
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("satryaputra's public files");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    const markdown = container.querySelector('svg[viewBox="0 0 208 128"] g');
    expect(markdown?.getAttribute("fill")).toBe("currentColor");
    const github = container.querySelector('a[href="https://github.com/satryaputra/notable"] svg');
    expect(github?.getAttribute("fill")).toBe("currentColor");

    const grid = container.querySelector('button[aria-label="Grid view"]');
    const list = container.querySelector('button[aria-label="List view"]');
    expect(grid?.getAttribute("aria-pressed")).toBe("true");
    expect(list?.getAttribute("aria-pressed")).toBe("false");
    expect(grid?.classList.contains("ring-ring/60")).toBe(true);
    expect(grid?.className).toContain("focus-visible:ring-ring");
    expect(list?.className).toContain("focus-visible:ring-ring");
    const activeStroke = Number(grid?.querySelector("svg")?.getAttribute("stroke-width"));
    const inactiveStroke = Number(list?.querySelector("svg")?.getAttribute("stroke-width"));
    expect(activeStroke).toBeGreaterThan(inactiveStroke);
  });

  it("gives a transparent whiteboard preview a dark-mode paper surface without inverting images", async () => {
    setDarkTheme();
    const boardProfile = {
      ...ownerProfile,
      items: [
        {
          type: "file",
          name: "Checkout sketches",
          slug: "checkout-sketches",
          kind: "excalidraw",
          sizeBytes: 10240,
          itemCount: null,
          updatedAt: Date.now(),
          previewUrl: "/api/public/satryaputra/thumbs/board-1",
        },
      ],
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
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
      if (url === "/api/public" || url.endsWith("/api/public")) return json(boardProfile);
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("Checkout sketches");
    const preview = container.querySelector('img[src="/api/public/satryaputra/thumbs/board-1"]');
    expect(preview).not.toBeNull();
    expect(preview?.parentElement?.className).toContain("dark:bg-foreground");
    expect(preview?.className).not.toContain("invert");
  });

  it("keeps the hosted landing hero and diagram mounted while the profile request is pending", async () => {
    let resolveProfile: ((value: Response) => void) | undefined;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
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
      if (url === "/api/public" || url.endsWith("/api/public")) {
        return new Promise<Response>((resolve) => {
          resolveProfile = resolve;
        });
      }
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("Your engineering tools,");
    expect(container.textContent).toContain("Self hosted");
    expect(container.textContent).toContain("Try free");
    expect(
      container.querySelector('[aria-label^="Notable runs on Cloudflare Workers"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain("Loading profile");
    expect(container.textContent).not.toContain("Loading Notable");
    expect(container.textContent).not.toContain("This page is unavailable");
    expect(container.textContent).toContain("Loading public files");
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();

    const started = Date.now();
    while (!resolveProfile && Date.now() - started < 4000) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    expect(resolveProfile).toBeDefined();
    await act(async () => {
      resolveProfile?.(json(ownerProfile));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(container.textContent).toContain("No public files yet.");
    expect(container.textContent).toContain("Your engineering tools,");
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("shows an inline error with Retry on a failed landing profile without losing the hero", async () => {
    let attempts = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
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
      if (url === "/api/public" || url.endsWith("/api/public")) {
        attempts += 1;
        return attempts === 1 ? json({ error: "temporary" }, 500) : json(ownerProfile);
      }
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("Retry");
    expect(container.textContent).toContain("Could not load public files");
    expect(container.textContent).toContain("Your engineering tools,");
    expect(
      container.querySelector('a[href="https://github.com/satryaputra/notable"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain("This page is unavailable");

    const retry = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry",
    );
    await act(async () => {
      retry?.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(container.textContent).toContain("No public files yet.");
    expect(container.textContent).toContain("Your engineering tools,");
    expect(attempts).toBe(2);
  });

  it("keeps loaded content visible when a background profile refetch fails", async () => {
    const client = await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("No public files yet.");
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/public")) return json({ error: "temporary" }, 500);
      return json({ error: "unexpected" }, 500);
    });
    await act(async () => {
      await client.refetchQueries({ queryKey: ["public-profile", "owner-home"] });
    });
    expect(container.textContent).toContain("No public files yet.");
    expect(container.textContent).toContain("Your engineering tools,");
    expect(container.textContent).not.toContain("Could not load public files");
    expect(container.textContent).not.toContain("This page is unavailable");
  });

  it("does not show landing actions until the session resolves on a hinted SPA boot", async () => {
    let resolveMe: ((value: Response) => void) | undefined;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) {
        return new Promise<Response>((resolve) => {
          resolveMe = resolve;
        });
      }
      if (url === "/api/public" || url.endsWith("/api/public")) return json(ownerProfile);
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("Loading Notable");
    expect(container.textContent).not.toContain("Try free");
    expect(container.textContent).not.toContain("Your engineering tools,");
    expect(container.textContent).not.toContain("Sign in");
    expect(container.textContent).not.toContain("Dashboard");

    const started = Date.now();
    while (!resolveMe && Date.now() - started < 4000) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    expect(resolveMe).toBeDefined();
    await act(async () => {
      resolveMe?.(json(memberMe));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await waitForText("Your engineering tools,");
    expect(container.textContent).toContain("Dashboard");
    expect(container.textContent).not.toContain("Sign in");
    expect(
      [...container.querySelectorAll('a[href="/dashboard"]')].some((link) =>
        link.textContent?.includes("Try free"),
      ),
    ).toBe(true);
  });

  it("shows no landing or Try free during delayed incomplete membership after a hinted SPA boot", async () => {
    let resolveMe: ((value: Response) => void) | undefined;
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_new";
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) {
        return new Promise<Response>((resolve) => {
          resolveMe = resolve;
        });
      }
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("Loading Notable");
    expect(container.textContent).not.toContain("Try free");
    expect(container.textContent).not.toContain("Your engineering tools,");
    expect(container.textContent).not.toContain("Loading public files");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/public"))).toBe(false);

    const started = Date.now();
    while (!resolveMe && Date.now() - started < 4000) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    expect(resolveMe).toBeDefined();
    await act(async () => {
      resolveMe?.(json(incompleteMe));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await waitForText("Choose your username");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
      "/onboarding?next=%2Fdashboard",
    );
    expect(container.textContent).not.toContain("Try free");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/public"))).toBe(false);
  });

  it("keeps the guest SSR landing and its files visible until React has profile data", async () => {
    let resolveProfile: ((value: Response) => void) | undefined;
    const ssrLanding = document.createElement("div");
    ssrLanding.id = "ssr-landing";
    ssrLanding.textContent = "Your engineering tools, in one workspace. Loaded SSR files";
    document.body.appendChild(ssrLanding);
    document.documentElement.classList.add("light");
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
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
      if (url === "/api/public" || url.endsWith("/api/public")) {
        return new Promise<Response>((resolve) => {
          resolveProfile = resolve;
        });
      }
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(document.getElementById("ssr-landing")?.textContent).toContain("Loaded SSR files");
    expect(container.textContent).not.toContain("Your engineering tools,");
    expect(container.textContent).not.toContain("Loading public files");
    const waitStarted = Date.now();
    while (!resolveProfile && Date.now() - waitStarted < 4000) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    expect(resolveProfile).toBeDefined();
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/public")).toHaveLength(1);

    await act(async () => {
      resolveProfile?.(json(ownerProfile));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(document.getElementById("ssr-landing")).toBeNull();
    expect(document.documentElement.classList.contains("light")).toBe(false);
    expect(document.body.textContent?.match(/Your engineering tools,/g)).toHaveLength(1);
    expect(container.textContent).toContain("satryaputra's public files");
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/public")).toHaveLength(1);
  });

  it("seeds the guest landing from SSR public data and keeps files on failed refetch", async () => {
    const ssrLanding = document.createElement("div");
    ssrLanding.id = "ssr-landing";
    ssrLanding.textContent = "Your engineering tools, loaded SSR files";
    document.body.appendChild(ssrLanding);
    const bootstrap = document.createElement("script");
    bootstrap.id = "ssr-profile";
    bootstrap.type = "application/json";
    bootstrap.textContent = JSON.stringify({
      ...ownerProfile,
      items: [
        {
          type: "file",
          name: "SSR receipt",
          slug: "ssr-receipt",
          kind: "notes",
          sizeBytes: 64,
          itemCount: null,
          updatedAt: Date.now(),
          previewUrl: null,
        },
      ],
    });
    document.body.appendChild(bootstrap);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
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
      return json({ error: "temporary" }, 500);
    });

    const client = await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("satryaputra's public files");
    expect(document.getElementById("ssr-landing")).toBeNull();
    expect(document.getElementById("ssr-profile")).toBeNull();
    expect(container.textContent).toContain("Your engineering tools,");
    expect(container.textContent).toContain("SSR receipt");
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/public")).toBe(false);

    await act(async () => {
      await client.refetchQueries({ queryKey: ["public-profile", "owner-home"] });
    });
    expect(container.textContent).toContain("SSR receipt");
    expect(container.textContent).not.toContain("Could not load public files");
    expect(container.textContent).not.toContain("Loading public files");
  });

  it("does not restart the boot splash when a failed session probe is refetched", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) return json({ error: "unavailable" }, 503);
      if (url === "/api/public" || url.endsWith("/api/public")) return json(ownerProfile);
      return json({ error: "unexpected" }, 500);
    });

    const client = await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("Your engineering tools,");
    expect(container.textContent).not.toContain("Loading Notable");

    await act(async () => {
      await client.refetchQueries({ queryKey: ["me"] });
    });
    expect(container.textContent).toContain("Your engineering tools,");
    expect(container.textContent).not.toContain("Loading Notable");
  });

  it("keeps the unavailable page for a missing named public profile", async () => {
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/missing-user",
    );
    await waitForText("This page is unavailable");
    expect(container.textContent).not.toContain("Your engineering tools,");
  });

  it("stacks the hero below lg while switching the top nav at md", async () => {
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("satryaputra's public files");
    const hero = container.querySelector("main section");
    const diagram = container.querySelector("#architecture");
    const header = container.querySelector("main")?.previousElementSibling;
    expect(hero?.className).toContain("lg:flex");
    expect(hero?.className).not.toContain("md:flex");
    expect(diagram?.className).toContain("lg:w-[492px]");
    expect(diagram?.className).not.toContain("md:w-[492px]");
    expect(header?.className).toContain("h-16");
    expect(header?.className).toContain("md:h-20");
    expect(hero?.querySelector("p")?.className).toContain("lg:leading-[25px]");
    expect(hero?.querySelector("p br")?.className).toContain("hidden sm:block");
    const tryFree = [...(hero?.querySelectorAll("a") ?? [])].find(
      (link) => link.textContent === "Try free",
    );
    expect(tryFree?.className).toContain("h-10");
    expect(tryFree?.className).toContain("sm:h-9");
  });

  it("keeps the dark missing-preview fallback on the dark surface without touching the file art", async () => {
    const fallbackProfile = {
      ...ownerProfile,
      items: [
        {
          type: "file",
          name: "Empty board",
          slug: "empty-board",
          kind: "excalidraw",
          sizeBytes: 0,
          itemCount: null,
          updatedAt: Date.now(),
          previewUrl: null,
        },
      ],
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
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
      if (url === "/api/public" || url.endsWith("/api/public")) return json(fallbackProfile);
      return json({ error: "unexpected" }, 500);
    });
    setDarkTheme();
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("Empty board");
    const glyph = container.querySelector('[data-type="excalidraw"]');
    expect(glyph?.className).toContain("file-art");
    const frame = glyph?.parentElement;
    expect(frame?.className).toContain("bg-sidebar");
    expect(frame?.className).not.toContain("dark:bg-foreground");
  });

  it("loads a claimed username home from its own profile address", async () => {
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/home",
    );
    await waitForText("home's public files");
    expect(container.textContent).toContain("No public files yet.");
    expect(container.textContent).not.toContain("satryaputra's public files");
    expect(fetchMock.mock.calls.some((call) => String(call[0]) === "/api/public/home")).toBe(true);
  });

  it("lets an incomplete member keep browsing a public profile", async () => {
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_new";
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) return json(incompleteMe);
      if (url.includes("/api/public/alice-notes")) return json(aliceProfile);
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/alice-notes",
    );
    await waitForText("Receipt runbook");
    expect(container.textContent).not.toContain("Choose your username");
  });

  it("shows Dashboard for a signed-in member and keeps the public collection", async () => {
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_alice";
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) return json(memberMe);
      if (url === "/api/public" || url.endsWith("/api/public")) return json(ownerProfile);
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/",
    );
    await waitForText("Dashboard");
    expect(container.textContent).toContain("satryaputra");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/");
  });

  it("shows a published item title from its stable public address", async () => {
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/alice-notes/receipt-runbook",
    );
    await waitForText("Receipt runbook");
    expect(container.textContent).toContain("alice-notes");
    expect(container.textContent).toContain("Hello public readers.");
    expect(container.textContent).toContain("Copy link");
    expect(container.textContent).not.toContain("Try free");
  });

  it("rechecks Allow downloads before a public Note keyboard export", async () => {
    let allowDownload = true;
    const click = vi.fn();
    const createObjectURL = vi.fn(() => "blob:public-note");
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(click);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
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
      if (url.includes("/api/public/alice-notes/items/receipt-runbook")) {
        return json({
          username: "alice-notes",
          avatarUrl: aliceProfile.avatarUrl,
          slug: "receipt-runbook",
          name: "Receipt runbook",
          type: "file",
          kind: "notes",
          canonicalPath: "/alice-notes/receipt-runbook",
          allowDownload,
          updatedAt: Date.now(),
          markdownSource: "# Receipt runbook\n\nHello public readers.",
          markdownHtml: "<h1>Receipt runbook</h1><p>Hello public readers.</p>",
        });
      }
      if (url.includes("/api/public/alice-notes")) return json(aliceProfile);
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/alice-notes/receipt-runbook",
    );
    await waitForText("Hello public readers.");
    expect(container.textContent).toContain("Download");

    allowDownload = false;
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "S",
          code: "KeyS",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(click).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Hello public readers.");
  });

  it("switches the public collection between Grid and List", async () => {
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/alice-notes",
    );
    await waitForText("Receipt runbook");
    const list = [...container.querySelectorAll("a,button")].find(
      (el) => el.getAttribute("aria-label") === "List view",
    );
    await act(async () => {
      (list as HTMLElement | undefined)?.click();
    });
    await waitForText("Modified");
    expect(container.textContent).toContain("503 B");
    expect(
      [...container.querySelectorAll("button[aria-pressed]")].filter(
        (button) => button.getAttribute("aria-pressed") === "true",
      ),
    ).toHaveLength(1);
  });

  it("keeps the ordered array in nested Grid and List after hydration", async () => {
    const nestedItems = [
      {
        type: "file" as const,
        name: "Pinned note",
        slug: "pinned-note",
        kind: "notes",
        sizeBytes: 64,
        itemCount: null,
        updatedAt: Date.now(),
        previewUrl: null,
      },
      {
        type: "folder" as const,
        name: "Nested folder",
        slug: "nested-folder",
        kind: "folder",
        sizeBytes: null,
        itemCount: 1,
        updatedAt: Date.now(),
        previewUrl: null,
      },
    ];
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: false,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      if (url.includes("/api/public/alice-notes/items/curated-parent")) {
        return json({
          username: "alice-notes",
          avatarUrl: aliceProfile.avatarUrl,
          slug: "curated-parent",
          name: "Curated parent",
          type: "folder",
          kind: "folder",
          canonicalPath: "/alice-notes/curated-parent",
          allowDownload: true,
          updatedAt: Date.now(),
          markdownHtml: null,
          markdownSource: null,
          breadcrumbs: [],
          items: nestedItems,
          parentPath: null,
        });
      }
      return json({ error: "unexpected" }, 500);
    });

    for (const [path, expected] of [
      ["/alice-notes/curated-parent", "Grid view"],
      ["/alice-notes/curated-parent?view=list", "List view"],
    ] as const) {
      await render(
        <HostedAuthGate>
          <App />
        </HostedAuthGate>,
        path,
      );
      await waitForText("Pinned note");
      const links = [...container.querySelectorAll("main a")].map((link) =>
        link.getAttribute("href"),
      );
      const query = expected === "List view" ? "?view=list" : "";
      const pinned = links.indexOf(`/alice-notes/pinned-note${query}`);
      expect(pinned).toBeGreaterThanOrEqual(0);
      expect(pinned).toBeLessThan(links.indexOf(`/alice-notes/nested-folder${query}`));
      expect(container.textContent).toContain(expected === "Grid view" ? "1 item" : "Modified");
    }
  });

  it("lets a creator pin and reorder publications from the Public tab", async () => {
    const layoutUpdates: Array<{
      items: Array<{
        type: "file" | "folder";
        id: string;
        pinned: boolean;
        position: number;
      }>;
    }> = [];
    let publicItems = [
      {
        id: "folder-guides",
        type: "folder" as const,
        name: "Guides",
        kind: "folder",
        slug: "guides",
        allowDownload: true,
        updatedAt: 20,
        canonicalPath: "/alice-notes/guides",
        pinned: false,
        position: null as number | null,
      },
      {
        id: "note-newer",
        type: "file" as const,
        name: "Newer note",
        kind: "notes",
        slug: "newer-note",
        allowDownload: true,
        updatedAt: 20,
        canonicalPath: "/alice-notes/newer-note",
        pinned: false,
        position: null as number | null,
      },
      {
        id: "note-older",
        type: "file" as const,
        name: "Older note",
        kind: "notes",
        slug: "older-note",
        allowDownload: true,
        updatedAt: 10,
        canonicalPath: "/alice-notes/older-note",
        pinned: false,
        position: null as number | null,
      },
    ];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/publications" || url.endsWith("/api/publications")) {
        return json({ publications: publicItems });
      }
      if (url.endsWith("/api/publications/layout") && init?.method === "PATCH") {
        const update = JSON.parse(String(init.body)) as (typeof layoutUpdates)[number];
        layoutUpdates.push(update);
        publicItems = publicItems
          .map((item) => {
            const layout = update.items.find(
              (entry) => entry.id === item.id && entry.type === item.type,
            );
            return layout ? { ...item, ...layout } : item;
          })
          .sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            return (
              (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER)
            );
          });
        return json({ ok: true });
      }
      return json({ error: "unexpected" }, 500);
    });

    await render(<PublicTab />, "/files/public");
    await waitForText("Older note");

    const moveUp = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Move Older note up",
    );
    await act(async () => {
      (moveUp as HTMLButtonElement | undefined)?.click();
    });
    const pin = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Pin Older note on profile",
    );
    await act(async () => {
      (pin as HTMLButtonElement | undefined)?.click();
    });

    expect(layoutUpdates).toHaveLength(2);
    expect(layoutUpdates[0]?.items.map((item) => item.id)).toEqual([
      "folder-guides",
      "note-older",
      "note-newer",
    ]);
    expect(layoutUpdates[1]?.items.find((item) => item.id === "note-older")).toMatchObject({
      pinned: true,
    });
  });

  it("offers profile layout editing only to the profile creator", async () => {
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_alice";
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) return json(memberMe);
      if (url.includes("/api/public/alice-notes")) return json(aliceProfile);
      if (url.includes("/api/public/satryaputra")) return json(ownerProfile);
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/alice-notes",
    );
    await waitForText("Edit layout");
    const edit = container.querySelector('a[href="/files/public"]');
    expect(edit?.textContent?.trim()).toBe("Edit layout");
    expect(edit?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");

    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/satryaputra",
    );
    await waitForText("satryaputra's public files");
    expect(container.querySelector('a[href="/files/public"]')).toBeNull();
  });

  it("adds View public profile and Copy profile link to the hosted member menu", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const open = vi.fn();
    vi.stubGlobal("open", open);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "notable.example",
          registrationEnabled: false,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) return json(memberMe);
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <SidebarUserMenu
          user={{
            id: "user-alice",
            email: "alice@hosted.test",
            firstName: "Alice",
            lastName: "Notes",
            isAdmin: false,
          }}
        />
        <Routes>
          <Route path="/dashboard" element={<div>Dashboard home</div>} />
        </Routes>
      </ClerkHostedProvider>,
      "/dashboard",
    );
    const trigger = container.querySelector('[aria-label="Account menu for Alice Notes"]');
    await act(async () => {
      (trigger as HTMLButtonElement | null)?.click();
    });
    await waitForText("View public profile");
    expect(document.body.textContent).toContain("Copy profile link");
    const view = [...document.body.querySelectorAll("[role='menuitem'], button, a")].find((el) =>
      el.textContent?.includes("View public profile"),
    );
    await act(async () => {
      (view as HTMLElement | undefined)?.click();
    });
    expect(open).toHaveBeenCalledWith("/alice-notes", "_blank", "noopener,noreferrer");
    const triggerAgain = container.querySelector('[aria-label="Account menu for Alice Notes"]');
    await act(async () => {
      (triggerAgain as HTMLButtonElement | null)?.click();
    });
    const copy = [...document.body.querySelectorAll("[role='menuitem'], button, a")].find((el) =>
      el.textContent?.includes("Copy profile link"),
    );
    await act(async () => {
      (copy as HTMLElement | undefined)?.click();
    });
    expect(writeText).toHaveBeenCalledWith("http://localhost:3000/alice-notes");
  });

  it("toggles the theme beside Sign in on the public profile page", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, String(value)),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
      key: () => store.keys().next().value ?? null,
      get length() {
        return store.size;
      },
    });
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/alice-notes",
    );
    await waitForText("Receipt runbook");
    const signIn = [...container.querySelectorAll("a")].find(
      (link) => link.textContent === "Sign in",
    );
    expect(signIn).toBeDefined();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="Switch to dark theme"]',
    );
    expect(toggle).not.toBeNull();
    expect(signIn?.parentElement).toBe(toggle?.parentElement);
    expect(toggle?.nextElementSibling).toBe(signIn);
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    await act(async () => {
      toggle?.click();
    });
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(store.get("inkwell:theme")).toBe("dark");
    expect(container.querySelector('[aria-label="Switch to light theme"]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Switch to light theme"]')?.click();
    });
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(store.get("inkwell:theme")).toBe("light");
  });

  it("toggles the theme beside Sign in on a public published item page", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, String(value)),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
      key: () => store.keys().next().value ?? null,
      get length() {
        return store.size;
      },
    });
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/alice-notes/receipt-runbook",
    );
    await waitForText("Hello public readers.");
    const signIn = [...container.querySelectorAll("a")].find(
      (link) => link.textContent === "Sign in",
    );
    expect(signIn).toBeDefined();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="Switch to dark theme"]',
    );
    expect(toggle).not.toBeNull();
    expect(signIn?.parentElement).toBe(toggle?.parentElement);
    expect(toggle?.nextElementSibling).toBe(signIn);

    await act(async () => {
      toggle?.click();
    });
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(store.get("inkwell:theme")).toBe("dark");
    expect(container.querySelector('[aria-label="Switch to light theme"]')).not.toBeNull();
  });
});
