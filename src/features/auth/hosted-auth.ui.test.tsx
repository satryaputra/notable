// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/app/App";
import { ClerkHostedProvider } from "@/app/ClerkHostedProvider";
import { HostedAuthGate } from "@/app/providers";
import { SidebarUserMenu } from "@/components/shell/SidebarUserMenu";
import { useMe } from "@/data/auth";
import { ProfileSection } from "@/features/settings/sections/ProfileSection";
import { keys } from "@/lib/api/query-keys";
import { ThemeProvider } from "@/lib/theme";
import { HostedLoginPage } from "./HostedLoginPage";
import { HostedSsoCallbackPage } from "./HostedSsoCallbackPage";
import { InviteAcceptPage } from "./InviteAcceptPage";
import { LoginPage } from "./LoginPage";

const clerkAuth = {
  isLoaded: true,
  isSignedIn: false,
  userId: null as string | null,
};
const authenticateWithRedirect = vi.fn(async () => undefined);
const startSso = vi.fn(async () => ({ error: null as Error | null }));
const clerkSignOut = vi.fn(async (_options?: { redirectUrl?: string }) => undefined);
const callbackProps = vi.fn();
const ssoCallbackProps = vi.fn();
const signUpProps = vi.fn();
type HostedSsoCallbacks = {
  navigateToApp: (params: { decorateUrl: (url: string) => string }) => void;
  navigateToSignIn: () => void;
  navigateToSignUp: () => void;
};
type MockClerkSignUp = {
  id?: string;
  status?: string;
  protectCheck?: { status?: string } | null;
  verifications?: {
    externalAccount?: { status?: string | null; error?: unknown };
  };
};
const mockSignUp: MockClerkSignUp = {};
const mockSignUpErrors: { global: unknown[] | null } = { global: null };
let clerkProviderMounted = false;

vi.mock("@clerk/react", () => ({
  ClerkProvider: ({ children }: { children: ReactNode }) => {
    clerkProviderMounted = true;
    return children;
  },
  AuthenticateWithRedirectCallback: (props: unknown) => {
    callbackProps(props);
    if (!clerkProviderMounted) {
      throw new Error("Clerk is unavailable");
    }
    return null;
  },
  HandleSSOCallback: (props: unknown) => {
    ssoCallbackProps(props);
    if (!clerkProviderMounted) {
      throw new Error("Clerk is unavailable");
    }
    return <div data-testid="handle-sso-callback" />;
  },
  SignUp: (props: unknown) => {
    signUpProps(props);
    if (!clerkProviderMounted) {
      throw new Error("Clerk is unavailable");
    }
    return <div data-testid="clerk-sign-up">Clerk sign-up</div>;
  },
  useAuth: () => clerkAuth,
  useClerk: () => {
    if (!clerkProviderMounted) {
      throw new Error("Clerk is unavailable");
    }
    return { signOut: clerkSignOut };
  },
  useSignIn: () => ({
    signIn: { sso: startSso },
    errors: { global: null },
    fetchStatus: "idle",
  }),
  useSignUp: () => ({
    signUp: mockSignUp,
    errors: mockSignUpErrors,
    fetchStatus: "idle",
  }),
}));

vi.mock("@clerk/react/legacy", () => ({
  useSignIn: () => ({
    isLoaded: true,
    signIn: { authenticateWithRedirect },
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
  return (
    <div data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</div>
  );
}

function PrivateEmailProbe({ seen }: { seen: string[] }) {
  const me = useMe();
  const email = me.data?.email ?? "empty";
  seen.push(email);
  return <div data-testid="private-email">{email}</div>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function meCalls() {
  return fetchMock.mock.calls.filter((call) => String(call[0]).includes("/api/me"));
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
        <ThemeProvider>
          <MemoryRouter initialEntries={[path]}>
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

describe("hosted GitHub login UI", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    clerkAuth.isLoaded = true;
    clerkAuth.isSignedIn = false;
    clerkAuth.userId = null;
    clerkProviderMounted = false;
    authenticateWithRedirect.mockClear();
    startSso.mockClear();
    callbackProps.mockClear();
    ssoCallbackProps.mockClear();
    signUpProps.mockClear();
    delete mockSignUp.id;
    mockSignUp.status = "missing_requirements";
    mockSignUp.protectCheck = null;
    mockSignUp.verifications = { externalAccount: { status: null, error: null } };
    mockSignUpErrors.global = null;
    clerkSignOut.mockReset();
    clerkSignOut.mockImplementation(async () => undefined);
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

  it.each([
    ["/f/example?view=list", "/f/example?view=list"],
    ["//outside.example", "/dashboard"],
    ["/share/public-token", "/share/public-token"],
  ] as const)(
    "completes an open-registration GitHub callback through onboarding with next=%s",
    async (target, next) => {
      fetchMock.mockImplementation(async () =>
        json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        }),
      );
      await render(
        <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
          <HostedSsoCallbackPage />
        </ClerkHostedProvider>,
        `/login/sso-callback?next=${encodeURIComponent(target)}`,
      );
      await waitForText("Returning from GitHub");
      expect(callbackProps).not.toHaveBeenCalled();
      expect(ssoCallbackProps).toHaveBeenCalled();
      const callbacks = ssoCallbackProps.mock.calls.at(-1)?.[0] as HostedSsoCallbacks;
      await act(async () => {
        callbacks.navigateToApp({ decorateUrl: (url) => url });
      });
      expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
        `/onboarding?next=${encodeURIComponent(next)}`,
      );
      expect(authenticateWithRedirect).not.toHaveBeenCalled();
      expect(startSso).not.toHaveBeenCalled();
    },
  );

  it.each(["signIn", "signUp"] as const)(
    "returns a failed open-registration callback to login via navigateTo%s with safe next",
    async (failure) => {
      fetchMock.mockImplementation(async () =>
        json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        }),
      );
      await render(
        <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
          <HostedSsoCallbackPage />
        </ClerkHostedProvider>,
        "/login/sso-callback?next=%2Ffiles%2Fstarred",
      );
      await waitForText("Returning from GitHub");
      const callbacks = ssoCallbackProps.mock.calls.at(-1)?.[0] as HostedSsoCallbacks;
      await act(async () => {
        if (failure === "signIn") callbacks.navigateToSignIn();
        else callbacks.navigateToSignUp();
      });
      expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
        "/login?next=%2Ffiles%2Fstarred",
      );
      expect(authenticateWithRedirect).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "pending Protect challenge",
      {
        id: "signup_1",
        status: "missing_requirements",
        protectCheck: { status: "pending" },
      },
      "#/protect-check",
    ],
    [
      "missing requirements",
      {
        id: "signup_1",
        status: "missing_requirements",
        protectCheck: null,
      },
      "#/continue",
    ],
  ] as const)(
    "routes a sign-up callback with %s into SignUp hash recovery",
    async (_label, state, hashRoute) => {
      Object.assign(mockSignUp, state);
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/config")) {
          return json({
            mode: "hosted",
            hostedDomain: "localhost:5113",
            registrationEnabled: true,
            clerkPublishableKey: "pk_test_ui_fixture",
          });
        }
        if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
        return json({ error: "unexpected" }, 500);
      });
      await render(
        <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
          <Routes>
            <Route path="/login/sso-callback" element={<HostedSsoCallbackPage />} />
            <Route path="/login" element={<LoginPage />} />
          </Routes>
        </ClerkHostedProvider>,
        "/login/sso-callback?next=%2Fshare%2Fpublic-token",
      );
      await waitForText("Returning from GitHub");
      const callbacks = ssoCallbackProps.mock.calls.at(-1)?.[0] as HostedSsoCallbacks;
      await act(async () => {
        callbacks.navigateToSignUp();
      });
      expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
        `/login?next=%2Fshare%2Fpublic-token${hashRoute}`,
      );
      await waitForText("Clerk sign-up");
      expect(signUpProps).toHaveBeenLastCalledWith(
        expect.objectContaining({
          routing: "hash",
          forceRedirectUrl: "/onboarding?next=%2Fshare%2Fpublic-token",
          fallbackRedirectUrl: "/onboarding?next=%2Fshare%2Fpublic-token",
          signInForceRedirectUrl: "/share/public-token",
          signInFallbackRedirectUrl: "/share/public-token",
        }),
      );
      expect(authenticateWithRedirect).not.toHaveBeenCalled();
      expect(startSso).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "provider failure",
      {
        id: "signup_1",
        status: "missing_requirements",
        verifications: {
          externalAccount: { status: "failed", error: { code: "access_denied" } },
        },
      },
      null,
    ],
    [
      "challenge failure",
      {
        id: "signup_1",
        status: "missing_requirements",
        protectCheck: { status: "pending" },
      },
      [{ code: "action_blocked" }],
    ],
  ] as const)(
    "sends a genuine sign-up %s to plain login without recovery or retry",
    async (_label, state, globalErrors) => {
      Object.assign(mockSignUp, state);
      mockSignUpErrors.global = globalErrors as unknown[] | null;
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/config")) {
          return json({
            mode: "hosted",
            hostedDomain: "localhost:5113",
            registrationEnabled: true,
            clerkPublishableKey: "pk_test_ui_fixture",
          });
        }
        if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
        return json({ error: "unexpected" }, 500);
      });
      await render(
        <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
          <Routes>
            <Route path="/login/sso-callback" element={<HostedSsoCallbackPage />} />
            <Route path="/login" element={<LoginPage />} />
          </Routes>
        </ClerkHostedProvider>,
        "/login/sso-callback?next=%2Fshare%2Fpublic-token",
      );
      await waitForText("Returning from GitHub");
      const callbacks = ssoCallbackProps.mock.calls.at(-1)?.[0] as HostedSsoCallbacks;
      await act(async () => {
        callbacks.navigateToSignUp();
      });
      expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
        "/login?next=%2Fshare%2Fpublic-token",
      );
      await waitForText("Continue with GitHub");
      expect(container.querySelector('[data-testid="clerk-sign-up"]')).toBeNull();
      expect(authenticateWithRedirect).not.toHaveBeenCalled();
      expect(startSso).not.toHaveBeenCalled();
    },
  );

  it("keeps sign-up gated on the callback when registration is closed", async () => {
    fetchMock.mockImplementation(async () =>
      json({
        mode: "hosted",
        hostedDomain: "localhost:5113",
        registrationEnabled: false,
        clerkPublishableKey: "pk_test_ui_fixture",
      }),
    );
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <HostedSsoCallbackPage />
      </ClerkHostedProvider>,
      "/login/sso-callback?next=%2Ffiles%2Fstarred",
    );
    await waitForText("Returning from GitHub");
    expect(ssoCallbackProps).not.toHaveBeenCalled();
    expect(callbackProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        transferable: false,
        signInForceRedirectUrl: "/files/starred",
        signInFallbackRedirectUrl: "/files/starred",
        signUpForceRedirectUrl: "/login",
        signUpFallbackRedirectUrl: "/login",
        signInUrl: "/login?next=%2Ffiles%2Fstarred",
      }),
    );
  });

  it("recovers a protect-check challenge through SignUp hash routing when registration is open", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </ClerkHostedProvider>,
      "/login?next=%2Ffiles%2Fstarred#/protect-check",
    );
    await waitForText("Clerk sign-up");
    expect(container.querySelector('[data-testid="clerk-sign-up"]')).toBeTruthy();
    expect(container.textContent).not.toContain("Continue with GitHub");
    expect(signUpProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        routing: "hash",
        forceRedirectUrl: "/onboarding?next=%2Ffiles%2Fstarred",
        fallbackRedirectUrl: "/onboarding?next=%2Ffiles%2Fstarred",
        signInForceRedirectUrl: "/files/starred",
        signInFallbackRedirectUrl: "/files/starred",
        signInUrl: "/login?next=%2Ffiles%2Fstarred",
      }),
    );
    expect(authenticateWithRedirect).not.toHaveBeenCalled();
  });

  it("sanitizes protect-check recovery redirects", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        });
      }
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      return json({ error: "unexpected" }, 500);
    });
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </ClerkHostedProvider>,
      "/login?next=https://evil.example#/protect-check",
    );
    await waitForText("Clerk sign-up");
    expect(signUpProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        forceRedirectUrl: "/onboarding?next=%2Fdashboard",
        signInForceRedirectUrl: "/dashboard",
      }),
    );
  });

  it("does not expose SignUp for a protect-check hash when registration is closed", async () => {
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </ClerkHostedProvider>,
      "/login?next=%2Ffiles%2Fstarred#/protect-check",
    );
    await waitForText("Continue with GitHub");
    expect(signUpProps).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="clerk-sign-up"]')).toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(authenticateWithRedirect).not.toHaveBeenCalled();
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

  it("shows the GitHub logo in the button and ends at the button when registration is closed", async () => {
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </ClerkHostedProvider>,
    );
    await waitForText("Continue with GitHub");
    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Continue with GitHub"),
    );
    expect(button?.querySelector('svg[data-testid="github-logo"]')).toBeTruthy();
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(container.querySelector('a[href="/account-recovery"]')).toBeNull();
    expect(container.textContent).not.toContain("Recover an account pending deletion");
    expect(container.textContent).not.toContain("Registration is closed. Connected accounts");
    expect(container.textContent).not.toContain("New GitHub accounts can join");
  });

  it("ends at the button with the GitHub logo when registration is open", async () => {
    fetchMock.mockImplementation(async () =>
      json({
        mode: "hosted",
        hostedDomain: "localhost:5113",
        registrationEnabled: true,
        clerkPublishableKey: "pk_test_ui_fixture",
      }),
    );
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </ClerkHostedProvider>,
    );
    await waitForText("Continue with GitHub");
    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Continue with GitHub"),
    );
    expect(button?.querySelector('svg[data-testid="github-logo"]')).toBeTruthy();
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(container.textContent).not.toContain(
      "New GitHub accounts can join and choose a username",
    );
    expect(container.textContent).not.toContain("Registration is closed. Connected accounts");
    expect(container.querySelector('a[href="/account-recovery"]')).toBeNull();
    expect(signUpProps).not.toHaveBeenCalled();
    expect(authenticateWithRedirect).not.toHaveBeenCalled();
    expect(startSso).not.toHaveBeenCalled();
  });

  it.each(["/dashboard", "/share/example?view=grid"])(
    "checks onboarding before %s",
    async (next) => {
      const encoded = encodeURIComponent(next);
      fetchMock.mockImplementation(async () =>
        json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: true,
          clerkPublishableKey: "pk_test_ui_fixture",
        }),
      );
      await render(
        <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
          <Routes>
            <Route path="/login" element={<LoginPage />} />
          </Routes>
        </ClerkHostedProvider>,
        `/login?next=${encoded}`,
      );
      await waitForText("Continue with GitHub");
      const button = [...container.querySelectorAll("button")].find((el) =>
        el.textContent?.includes("Continue with GitHub"),
      );
      await act(async () => {
        button?.click();
      });
      expect(startSso).toHaveBeenCalledWith({
        strategy: "oauth_github",
        redirectCallbackUrl: `/login/sso-callback?next=${encoded}`,
        redirectUrl: `/onboarding?next=${encoded}`,
      });
      expect(authenticateWithRedirect).not.toHaveBeenCalled();
    },
  );

  it("shows a signIn.sso error and re-enables the open-registration button", async () => {
    fetchMock.mockImplementation(async () =>
      json({
        mode: "hosted",
        hostedDomain: "localhost:5113",
        registrationEnabled: true,
        clerkPublishableKey: "pk_test_ui_fixture",
      }),
    );
    startSso.mockResolvedValueOnce({ error: new Error("github unavailable") });
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </ClerkHostedProvider>,
    );
    await waitForText("Continue with GitHub");
    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Continue with GitHub"),
    );
    await act(async () => {
      button?.click();
    });
    await waitForText("github unavailable");
    expect(button?.disabled).toBe(false);
    expect(authenticateWithRedirect).not.toHaveBeenCalled();
  });

  it("keeps loading feedback and error messages while starting GitHub sign-in", async () => {
    let rejectSignIn!: (reason: Error) => void;
    authenticateWithRedirect.mockImplementationOnce(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          rejectSignIn = reject;
        }),
    );
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </ClerkHostedProvider>,
    );
    await waitForText("Continue with GitHub");
    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Continue with GitHub"),
    );
    await act(async () => {
      button?.click();
    });
    await waitForText("Continuing…");
    expect(button?.disabled).toBe(true);
    await act(async () => {
      rejectSignIn(new Error("github unavailable"));
    });
    await waitForText("github unavailable");
    expect(button?.disabled).toBe(false);
    expect(button?.querySelector('svg[data-testid="github-logo"]')).toBeTruthy();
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
    clerkProviderMounted = false;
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
          <ThemeProvider>
            <MemoryRouter>
              <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
                <div>workspace</div>
              </ClerkHostedProvider>
            </MemoryRouter>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    expect(client.getQueryData(keys.files.all)).toBeUndefined();
    expect(client.getQueryData(keys.me)).toBeUndefined();
  });

  it("does not render the previous account private identity after a Clerk user change", async () => {
    clerkAuth.isLoaded = true;
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_alice";
    const seen: string[] = [];
    const client = await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <PrivateEmailProbe seen={seen} />
      </ClerkHostedProvider>,
    );
    client.setQueryData(keys.me, {
      id: "user-alice-hosted",
      email: "alice@hosted.test",
      firstName: "Alice",
      lastName: "Notes",
      isAdmin: false,
      expiresAt: Date.now() + 60_000,
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ThemeProvider>
            <MemoryRouter>
              <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
                <PrivateEmailProbe seen={seen} />
              </ClerkHostedProvider>
            </MemoryRouter>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });
    expect(container.textContent).toContain("alice@hosted.test");

    seen.length = 0;
    clerkAuth.userId = "user_bob";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ThemeProvider>
            <MemoryRouter>
              <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
                <PrivateEmailProbe seen={seen} />
              </ClerkHostedProvider>
            </MemoryRouter>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    expect(seen).not.toContain("alice@hosted.test");
    expect(container.textContent).not.toContain("alice@hosted.test");
  });
});

describe("hosted auth boot and public routes", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    clerkAuth.isLoaded = true;
    clerkAuth.isSignedIn = false;
    clerkAuth.userId = null;
    clerkProviderMounted = false;
    authenticateWithRedirect.mockClear();
    clerkSignOut.mockReset();
    clerkSignOut.mockImplementation(async () => undefined);
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("does not probe /api/me until config and hosted Clerk have loaded", async () => {
    const config = deferred<Response>();
    clerkAuth.isLoaded = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) return config.promise;
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      return json({ error: "unexpected" }, 500);
    });

    const client = await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
    );
    expect(meCalls()).toHaveLength(0);

    await act(async () => {
      config.resolve(
        json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: false,
          clerkPublishableKey: "pk_test_ui_fixture",
        }),
      );
      await Promise.resolve();
    });
    expect(meCalls()).toHaveLength(0);

    clerkAuth.isLoaded = true;
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ThemeProvider>
            <MemoryRouter initialEntries={["/login"]}>
              <HostedAuthGate>
                <App />
              </HostedAuthGate>
              <LocationProbe />
            </MemoryRouter>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });
    await waitForText("Continue with GitHub");
    expect(meCalls().length).toBeGreaterThan(0);
  });

  it("does not cache an anonymous me result from before Clerk restores a signed-in session", async () => {
    clerkAuth.isLoaded = false;
    clerkAuth.isSignedIn = false;
    clerkAuth.userId = null;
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
        if (!clerkAuth.isLoaded || !clerkAuth.userId) {
          return json({ error: "not authenticated" }, 401);
        }
        return json({
          id: "user-alice-hosted",
          email: "alice@hosted.test",
          firstName: "Alice",
          lastName: "Notes",
          isAdmin: false,
          expiresAt: Date.now() + 60_000,
        });
      }
      return json({ files: [], folders: [], items: [] });
    });

    const client = await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/dashboard",
    );
    expect(meCalls()).toHaveLength(0);

    clerkAuth.isLoaded = true;
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_alice";
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ThemeProvider>
            <MemoryRouter initialEntries={["/dashboard"]}>
              <HostedAuthGate>
                <App />
              </HostedAuthGate>
              <LocationProbe />
            </MemoryRouter>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });
    await waitForText("Alice");
    expect(container.textContent).not.toContain("not connected");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/dashboard");
  });

  it("keeps public visitor routes usable when config fails", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) return json({ error: "unavailable" }, 503);
      if (url.includes("/api/share/")) {
        return json({ error: "share unavailable" }, 404);
      }
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/share/public-token",
    );
    await waitForText("Couldn't open this link");
    expect(container.querySelector('input[type="password"]')).toBeNull();
  });

  it("keeps public visitor routes usable when hosted Clerk is not configured", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: false,
          clerkPublishableKey: null,
        });
      }
      if (url.includes("/api/share/")) {
        return json({ error: "share unavailable" }, 404);
      }
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/share/public-token",
    );
    await waitForText("Couldn't open this link");
  });

  it("hides the password form unless config confirms self-hosted mode", async () => {
    const config = deferred<Response>();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) return config.promise;
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <Routes>
        <Route path="/login" element={<LoginPage />} />
      </Routes>,
    );
    expect(container.querySelector('input[type="password"]')).toBeNull();

    await act(async () => {
      config.resolve(json({ error: "unavailable" }, 503));
      await Promise.resolve();
    });
    await waitForText("could not be loaded");
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.querySelector('input[type="email"]')).toBeNull();
  });

  it("guards the SSO callback when Clerk is unavailable", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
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

    await render(
      <HostedAuthGate>
        <Routes>
          <Route path="/login/sso-callback" element={<HostedSsoCallbackPage />} />
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </HostedAuthGate>,
      "/login/sso-callback?next=/dashboard",
    );
    await waitForText("Welcome back");
    expect(container.textContent).not.toContain("Returning from GitHub");
  });

  it("keeps the direct /account-recovery route available", async () => {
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
      if (url.includes("/api/me")) return json({ error: "not authenticated" }, 401);
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <HostedAuthGate>
        <App />
      </HostedAuthGate>,
      "/account-recovery",
    );
    await waitForText("Recover account");
    await waitForText("Sign in with GitHub");
  });
});

describe("hosted account switching and logout", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    clerkAuth.isLoaded = true;
    clerkAuth.isSignedIn = true;
    clerkAuth.userId = "user_alice";
    clerkProviderMounted = false;
    clerkSignOut.mockReset();
    clerkSignOut.mockImplementation(async () => undefined);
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
      if (url.includes("/api/auth/logout")) return json({ ok: true });
      return json({ error: "unexpected" }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("shows an error when switching accounts and signOut rejects", async () => {
    clerkSignOut.mockRejectedValueOnce(new Error("clerk unavailable"));
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<HostedLoginPage />} />
        </Routes>
      </ClerkHostedProvider>,
      "/login?next=/files/starred",
    );
    await waitForText("Use a different GitHub account");
    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Use a different GitHub account"),
    );
    await act(async () => {
      button?.click();
    });
    await waitForText("clerk unavailable");
  });

  it("preserves a safe next destination when switching hosted accounts", async () => {
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<HostedLoginPage />} />
        </Routes>
      </ClerkHostedProvider>,
      "/login?next=/files/starred",
    );
    await waitForText("Use a different GitHub account");
    const button = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Use a different GitHub account"),
    );
    await act(async () => {
      button?.click();
    });
    expect(clerkSignOut).toHaveBeenCalledWith(
      expect.objectContaining({
        redirectUrl: "/login?next=%2Ffiles%2Fstarred",
      }),
    );
  });

  it("keeps the retry action available when Clerk still has a session after failed logout", async () => {
    const client = await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <Routes>
          <Route path="/login" element={<HostedLoginPage />} />
          <Route path="/dashboard" element={<div>Dashboard home</div>} />
        </Routes>
      </ClerkHostedProvider>,
      "/login?signOutFailed=1",
    );
    await act(async () => {
      client.setQueryData(keys.me, { id: "user_alice" });
    });
    await waitForText("Retry sign out");
    expect(container.textContent).not.toContain("Dashboard home");
  });

  it("clears local logout state when hosted signOut rejects", async () => {
    const warning = vi.spyOn(toast, "error");
    const success = vi.spyOn(toast, "success");
    clerkSignOut.mockRejectedValueOnce(new Error("clerk unavailable"));
    const client = await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <SidebarUserMenu
          user={{
            id: "user-alice-hosted",
            email: "alice@hosted.test",
            firstName: "Alice",
            lastName: "Notes",
            isAdmin: false,
          }}
        />
        <Routes>
          <Route path="/dashboard" element={<div>Dashboard home</div>} />
          <Route path="/login" element={<div>Login destination</div>} />
        </Routes>
      </ClerkHostedProvider>,
      "/dashboard",
    );
    client.setQueryData(keys.files.all, [{ id: "file-private" }]);
    const trigger = container.querySelector('[aria-label="Account menu for Alice Notes"]');
    await act(async () => {
      (trigger as HTMLButtonElement | null)?.click();
    });
    await waitForText("Sign out");
    const signOut = [...document.body.querySelectorAll("[role='menuitem'], button")].find((el) =>
      el.textContent?.includes("Sign out"),
    );
    await act(async () => {
      (signOut as HTMLElement | undefined)?.click();
    });
    await waitForText("Login destination");
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("session may still be active"));
    expect(success).not.toHaveBeenCalled();
    warning.mockRestore();
    success.mockRestore();
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/auth/logout"))).toBe(
      true,
    );
    expect(client.getQueryData(keys.files.all)).toBeUndefined();
  });
});

describe("password controls require confirmed self-hosted mode", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("hides the profile password form while config is unresolved or hosted", async () => {
    const config = deferred<Response>();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) return config.promise;
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <ProfileSection
        user={{
          id: "user-alice-hosted",
          email: "alice@hosted.test",
          firstName: "Alice",
          lastName: "Notes",
          isAdmin: false,
        }}
      />,
    );
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.textContent).not.toContain("Change password");

    await act(async () => {
      config.resolve(
        json({
          mode: "hosted",
          hostedDomain: "localhost:5113",
          registrationEnabled: false,
          clerkPublishableKey: "pk_test_ui_fixture",
        }),
      );
      await Promise.resolve();
    });
    await waitForText("Password changes are not available");
    expect(container.querySelector('input[type="password"]')).toBeNull();
  });

  it("hides invite password fields unless config confirms self-hosted mode", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) return json({ error: "unavailable" }, 503);
      return json({ error: "unexpected" }, 500);
    });

    await render(
      <Routes>
        <Route path="/invite/:token" element={<InviteAcceptPage />} />
      </Routes>,
      "/invite/invite-token",
    );
    await waitForText("could not be loaded");
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/invites/"))).toBe(
      false,
    );
  });
});
