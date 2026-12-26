// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClerkHostedProvider } from "@/app/ClerkHostedProvider";
import { SidebarUserMenu } from "@/components/shell/SidebarUserMenu";
import { AdminSection } from "@/features/admin/AdminSection";
import { HostedAccountRecoveryPage } from "@/features/auth/HostedAccountRecoveryPage";
import { ThemeProvider } from "@/lib/theme";
import { ProfileSection } from "./sections/ProfileSection";

const clerkAuth = {
  isLoaded: true,
  isSignedIn: true,
  userId: "user_alice" as string | null,
};
let clerkProviderMounted = false;
const confirmDialogMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock("@/features/dialogs/dialogStore", () => ({
  confirmDialog: confirmDialogMock,
}));

vi.mock("@clerk/react", () => ({
  ClerkProvider: ({ children }: { children: ReactNode }) => {
    clerkProviderMounted = true;
    return children;
  },
  useAuth: () => clerkAuth,
  useClerk: () => {
    if (!clerkProviderMounted) throw new Error("Clerk is unavailable");
    return { signOut: async () => undefined };
  },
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

const hostedAlice = {
  id: "user-alice-hosted",
  email: "hosted.2001@users.noreply.notable.invalid",
  firstName: "alice-github",
  lastName: "",
  isAdmin: false,
  username: "alice-notes",
  avatarUrl: "https://avatars.githubusercontent.test/u/2001",
  githubLogin: "alice-github",
  onboardingComplete: true,
};

const hostedOwner = {
  id: "user-owner-hosted",
  email: "owner@hosted.test",
  firstName: "Owner",
  lastName: "Workspace",
  isAdmin: true,
  username: "satryaputra",
  avatarUrl: "https://avatars.githubusercontent.test/u/9001",
  githubLogin: "satryaputra",
  onboardingComplete: true,
};

const selfHostedAdmin = {
  id: "user-admin-local",
  email: "admin@inkwell.com",
  firstName: "Local",
  lastName: "Admin",
  isAdmin: true,
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

async function render(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <MemoryRouter>{ui}</MemoryRouter>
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

async function waitForFetch(path: string) {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    if (fetchMock.mock.calls.some(([input]) => String(input) === path)) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  throw new Error(`missing fetch: ${path}`);
}

function hostedConfig() {
  return json({
    mode: "hosted",
    hostedDomain: "localhost:5113",
    registrationEnabled: false,
    clerkPublishableKey: "pk_test_ui_fixture",
  });
}

function selfHostedConfig() {
  return json({
    mode: "self-hosted",
    hostedDomain: null,
    registrationEnabled: false,
  });
}

describe("hosted Settings identity", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    clerkProviderMounted = false;
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) return hostedConfig();
      if (url.endsWith("/api/me/deletion")) {
        return json(
          {
            requestedAt: 1,
            recoveryDeadline: Date.UTC(2026, 0, 31),
          },
          202,
        );
      }
      if (url.endsWith("/api/me/deletion/recover")) {
        return json({ ok: true, suspended: true });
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

  it("shows the GitHub avatar and permanent Notable username without a password or username form", async () => {
    await render(<ProfileSection user={hostedAlice} />);
    await waitForText("Username is permanent and cannot be changed.");
    const avatar = container.querySelector('img[alt="GitHub avatar"]') as HTMLImageElement | null;
    expect(avatar?.src).toBe("https://avatars.githubusercontent.test/u/2001");
    expect(container.textContent).toContain("alice-notes");
    expect(container.textContent).not.toContain("hosted.2001@users.noreply.notable.invalid");
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.querySelector('input[name="username"]')).toBeNull();
    expect(container.textContent).not.toContain("Change password");
    expect(container.textContent).not.toMatch(/change username|edit username/i);
  });

  it("replaces the previous member identity after an account switch", async () => {
    await render(<ProfileSection user={hostedAlice} />);
    await waitForText("alice-notes");
    await render(
      <ProfileSection
        user={{
          ...hostedAlice,
          id: "user-bob-hosted",
          email: "hosted.2002@users.noreply.notable.invalid",
          firstName: "bob-github",
          username: "bob-notes",
          avatarUrl: "https://avatars.githubusercontent.test/u/2002",
          githubLogin: "bob-github",
        }}
      />,
    );
    await waitForText("bob-notes");
    expect(container.textContent).not.toContain("alice-notes");
    const avatar = container.querySelector('img[alt="GitHub avatar"]') as HTMLImageElement | null;
    expect(avatar?.src).toBe("https://avatars.githubusercontent.test/u/2002");
  });

  it("requires confirmation before requesting hosted self-deletion and offers recovery", async () => {
    await render(<ProfileSection user={hostedAlice} />);
    await waitForText("Delete account");
    const requestButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Delete account"),
    );
    await act(async () => {
      requestButton?.click();
    });
    expect(container.textContent).toContain("Confirm permanent account deletion request?");
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/api/me/deletion"))).toBe(
      false,
    );

    const confirmButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Confirm deletion"),
    );
    await act(async () => {
      confirmButton?.click();
    });
    await waitForFetch("/api/me/deletion");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/me/deletion",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ confirm: true }),
      }),
    );
    expect(container.querySelector('a[href="/account-recovery"]')?.textContent).toContain(
      "Recover account",
    );
  });

  it("uses the signed-in identity to recover without clearing an independent suspension", async () => {
    await render(<HostedAccountRecoveryPage />);
    await waitForText("Recover account");
    const recoverButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Recover account"),
    );
    await act(async () => {
      recoverButton?.click();
    });
    await waitForFetch("/api/me/deletion/recover");
    expect(container.textContent).toContain(
      "Deletion was canceled, but this account is still suspended. Contact the Owner.",
    );
  });
});

describe("hosted account menu identity", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    clerkProviderMounted = false;
    clerkAuth.userId = "user_alice";
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) return hostedConfig();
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

  it("shows the GitHub avatar and Notable username in the account menu", async () => {
    await render(
      <ClerkHostedProvider publishableKey="pk_test_ui_fixture">
        <SidebarUserMenu user={hostedAlice} />
      </ClerkHostedProvider>,
    );
    await waitForText("alice-notes");
    const trigger = container.querySelector('[aria-label="Account menu for alice-notes"]');
    expect(trigger).toBeTruthy();
    const avatar = trigger?.querySelector('img[alt="GitHub avatar"]') as HTMLImageElement | null;
    expect(avatar?.src).toBe("https://avatars.githubusercontent.test/u/2001");
    await act(async () => {
      (trigger as HTMLButtonElement | null)?.click();
    });
    await waitForText("Sign out");
    expect(document.body.textContent).toContain("alice-notes");
    expect(document.body.textContent).not.toContain("hosted.2001@users.noreply.notable.invalid");
  });
});

describe("hosted admin hides invites and promotion", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    confirmDialogMock.mockClear();
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/config")) return hostedConfig();
      if (url.endsWith("/api/admin/users/user-alice-hosted/deletion")) {
        expect(init?.method).toBe("POST");
        return json(
          {
            requestedAt: 1,
            recoveryDeadline: Date.UTC(2026, 0, 31),
          },
          202,
        );
      }
      if (url.includes("/api/admin/users")) {
        return json({
          users: [
            {
              ...hostedOwner,
              isAdmin: false,
              disabled: false,
              createdAt: 1,
              updatedAt: 1,
              lastLoginAt: 1,
              fileCount: 0,
              storageBytes: 0,
              publicationCount: 0,
            },
            {
              ...hostedAlice,
              isAdmin: true,
              disabled: false,
              createdAt: 1,
              updatedAt: 1,
              lastLoginAt: 1,
              fileCount: 1,
              storageBytes: 12,
              publicationCount: 1,
            },
            {
              ...hostedAlice,
              id: "user-bob-hosted",
              username: "bob-notes",
              githubLogin: "bob-github",
              avatarUrl: "https://avatars.githubusercontent.test/u/2002",
              disabled: true,
              createdAt: 1,
              updatedAt: 1,
              lastLoginAt: null,
              fileCount: 0,
              storageBytes: 0,
              publicationCount: 0,
            },
          ],
        });
      }
      if (url.includes("/api/admin/invites")) {
        return json({
          invites: [
            {
              token: "invite-hosted-should-hide",
              status: "pending",
              createdBy: hostedOwner.id,
              createdAt: 1,
              expiresAt: null,
              usedByUserId: null,
              note: "Should stay hidden",
            },
          ],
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

  it("hides invitation controls and admin promotion in hosted mode", async () => {
    await render(<AdminSection selfId={hostedOwner.id} />);
    await waitForText("alice-notes");
    expect(container.textContent).toContain("Total hosted storage");
    expect(container.textContent).toContain("12 B");
    expect(container.textContent).toContain("1 publication");
    expect(container.textContent).toContain("0 publications");
    expect(container.textContent).toContain("Last login");
    expect(container.textContent).toContain("Storage");
    expect(
      [...container.querySelectorAll("span")].filter((span) => span.textContent === "Owner"),
    ).toHaveLength(1);
    const ownerActions = container.querySelector(
      '[aria-label="Actions for satryaputra"]',
    ) as HTMLButtonElement | null;
    expect(ownerActions).toBeInstanceOf(HTMLButtonElement);
    expect(ownerActions?.disabled).toBe(true);
    const avatar = container.querySelector(
      'img[alt="GitHub avatar for alice-notes"]',
    ) as HTMLImageElement | null;
    expect(avatar?.src).toBe("https://avatars.githubusercontent.test/u/2001");
    expect(container.textContent).not.toContain("Invites");
    expect(container.textContent).not.toContain("Create & copy link");
    expect(container.textContent).not.toContain("Should stay hidden");
    const actions = container.querySelector('[aria-label="Actions for alice-notes"]');
    await act(async () => {
      (actions as HTMLButtonElement | null)?.click();
    });
    expect(
      [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim()),
    ).toContain("Suspend");
    const managedDelete = [...document.querySelectorAll('[role="menuitem"]')].find((item) =>
      item.textContent?.includes("Delete account"),
    );
    expect(managedDelete).toBeTruthy();
    await act(async () => {
      (managedDelete as HTMLElement | undefined)?.click();
    });
    await waitForFetch("/api/admin/users/user-alice-hosted/deletion");
    expect(confirmDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Schedule deletion for alice-notes?",
        confirmLabel: "Request deletion",
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/users/user-alice-hosted/deletion",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ confirm: true }),
      }),
    );
    expect(document.body.textContent).not.toContain("Make admin");

    await act(async () => {
      (actions as HTMLButtonElement | null)?.click();
    });
    const suspendedActions = container.querySelector('[aria-label="Actions for bob-notes"]');
    await act(async () => {
      (suspendedActions as HTMLButtonElement | null)?.click();
    });
    await waitForText("Restore access");
    expect(
      [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim()),
    ).toContain("Restore access");
  });
});

describe("self-hosted Settings journeys stay intact", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/config")) return selfHostedConfig();
      if (url.includes("/api/admin/users")) {
        return json({
          users: [
            {
              ...selfHostedAdmin,
              disabled: false,
              createdAt: 1,
              updatedAt: 1,
              lastLoginAt: 1,
              fileCount: 2,
              storageBytes: 40,
            },
            {
              id: "user-member-local",
              email: "member@inkwell.com",
              firstName: "Local",
              lastName: "Member",
              isAdmin: false,
              disabled: false,
              createdAt: 1,
              updatedAt: 1,
              lastLoginAt: 1,
              fileCount: 0,
              storageBytes: 0,
            },
          ],
        });
      }
      if (url.includes("/api/admin/invites")) return json({ invites: [] });
      return json({ error: "unexpected" }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("keeps local profile, password, invite and administrator flows", async () => {
    await render(<ProfileSection user={selfHostedAdmin} />);
    await waitForText("Change password");
    expect(container.textContent).toContain("Local Admin");
    expect(container.textContent).toContain("admin@inkwell.com");
    expect(container.querySelector('input[type="password"]')).toBeTruthy();

    await render(<AdminSection selfId={selfHostedAdmin.id} />);
    await waitForText("Invites");
    expect(container.textContent).toContain("Create & copy link");
    const actions = container.querySelector('[aria-label="Actions for member@inkwell.com"]');
    await act(async () => {
      (actions as HTMLButtonElement | null)?.click();
    });
    await waitForText("Make admin");
  });
});
