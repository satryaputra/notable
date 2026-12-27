// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/app/App";
import { ClerkHostedProvider } from "@/app/ClerkHostedProvider";
import { HostedAuthGate } from "@/app/providers";
import { ThemeProvider } from "@/lib/theme";
import { HostedOnboardingPage } from "./HostedOnboardingPage";
import { LoginPage } from "./LoginPage";

const clerkAuth = {
  isLoaded: true,
  isSignedIn: true,
  userId: "user_new" as string | null,
};

vi.mock("@clerk/react", () => ({
  ClerkProvider: ({ children }: { children: ReactNode }) => children,
  AuthenticateWithRedirectCallback: () => null,
  HandleSSOCallback: () => null,
  SignUp: () => null,
  useAuth: () => clerkAuth,
  useClerk: () => ({ signOut: vi.fn(async () => undefined) }),
  useSignIn: () => ({
    signIn: { sso: vi.fn(async () => ({ error: null })) },
    errors: { global: null },
    fetchStatus: "idle",
  }),
  useSignUp: () => ({
    signUp: {
      status: "missing_requirements",
      protectCheck: null,
      verifications: { externalAccount: { status: null, error: null } },
    },
    errors: { global: null },
    fetchStatus: "idle",
  }),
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

async function render(ui: ReactNode, path = "/onboarding") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <MemoryRouter initialEntries={[path]}>
            {ui}
            <LocationProbe />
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

describe("hosted username onboarding UI", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    clerkAuth.isLoaded = true;
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_new";
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
      if (url.includes("/api/usernames/availability")) {
        const parsed = new URL(url, "https://notable.example");
        const username = parsed.searchParams.get("username") ?? "";
        if (username.toLowerCase() === "taken-name") {
          return json({ username: "taken-name", available: false, reason: "taken" });
        }
        return json({ username: username.toLowerCase(), available: true, reason: null });
      }
      if (url.includes("/api/usernames/claim") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { username?: string };
        if (body.username === "taken-name") {
          return json({ error: "That username is taken." }, 409);
        }
        return json({ username: body.username });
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

  it("shows avatar, suggestion, availability, URL preview, permanence and Continue", async () => {
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/onboarding" element={<HostedOnboardingPage />} />
        </Routes>
      </ClerkHostedProvider>,
    );
    await waitForText("Choose your username");
    await waitForText("new-member");
    expect(
      container.querySelector('img[src="https://avatars.githubusercontent.test/u/4001"]'),
    ).toBeTruthy();
    const input = container.querySelector('input[name="username"]') as HTMLInputElement | null;
    expect(input?.value).toBe("new-member");
    await waitForText("available");
    expect(container.textContent).toContain("notable.example/new-member");
    expect(container.textContent?.toLowerCase()).toContain("permanent");
    expect(container.textContent).toContain("Continue to dashboard");
  });

  it("keeps the typed username after a conflict", async () => {
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/onboarding" element={<HostedOnboardingPage />} />
          <Route path="/dashboard" element={<div>Dashboard home</div>} />
        </Routes>
      </ClerkHostedProvider>,
    );
    await waitForText("Choose your username");
    await waitForText("new-member");
    const input = container.querySelector('input[name="username"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(input, "taken-name");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Continue to dashboard"),
    );
    await act(async () => {
      button?.click();
    });
    await waitForText("That username is taken");
    expect((container.querySelector('input[name="username"]') as HTMLInputElement).value).toBe(
      "taken-name",
    );
    expect(container.textContent).not.toContain("Dashboard home");
  });

  it.each(["/", "/dashboard"])("resumes incomplete onboarding from %s", async (path) => {
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      path,
    );
    await waitForText("Choose your username");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
      "/onboarding?next=%2Fdashboard",
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/public"))).toBe(false);
  });

  it("opens the dashboard after a successful username claim with a root return URL", async () => {
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/onboarding" element={<HostedOnboardingPage />} />
          <Route path="/dashboard" element={<div>Dashboard home</div>} />
        </Routes>
      </ClerkHostedProvider>,
      "/onboarding?next=%2F",
    );
    await waitForText("This username is available.");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    });
    await waitForText("Dashboard home");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/dashboard");
  });

  it("keeps a public share return URL through onboarding for a new member", async () => {
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/onboarding" element={<HostedOnboardingPage />} />
          <Route path="/share/:token" element={<div>Shared note</div>} />
        </Routes>
      </ClerkHostedProvider>,
      "/onboarding?next=%2Fshare%2Fpublic-token",
    );
    await waitForText("Choose your username");
    await waitForText("This username is available.");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    });
    await waitForText("Shared note");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
      "/share/public-token",
    );
  });

  it.each([
    ["/share/public-token", "Shared page", "/share/public-token"],
    ["/f/example?view=list", "Editor page", "/f/example?view=list"],
  ] as const)(
    "forwards an existing member from onboarding to %s",
    async (target, pageText, expectedLocation) => {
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
          return json({
            id: "user-existing-hosted",
            email: "existing@hosted.test",
            firstName: "Existing",
            lastName: "Member",
            isAdmin: false,
            expiresAt: Date.now() + 60_000,
            username: "existing-member",
            onboardingComplete: true,
            suggestedUsername: "existing-member",
            githubLogin: "Existing-Member",
          });
        }
        return json({ error: "unexpected" }, 500);
      });
      await render(
        <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
          <Routes>
            <Route path="/onboarding" element={<HostedOnboardingPage />} />
            <Route path="/share/:token" element={<div>Shared page</div>} />
            <Route path="/f/:id" element={<div>Editor page</div>} />
          </Routes>
        </ClerkHostedProvider>,
        `/onboarding?next=${encodeURIComponent(target)}`,
      );
      await waitForText(pageText);
      expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
        expectedLocation,
      );
      expect(container.textContent).not.toContain("Choose your username");
    },
  );

  it("lets an incomplete member keep browsing a public share page", async () => {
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
      if (url.includes("/api/share/")) return json({ error: "share unavailable" }, 404);
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/share/public-token",
    );
    await waitForText("Couldn't open this link");
    expect(container.textContent).not.toContain("Choose your username");
  });

  it("sends a signed-in incomplete member from login to onboarding", async () => {
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/onboarding" element={<div>Onboarding step</div>} />
        </Routes>
      </ClerkHostedProvider>,
      "/login",
    );
    await waitForText("Onboarding step");
  });
});
