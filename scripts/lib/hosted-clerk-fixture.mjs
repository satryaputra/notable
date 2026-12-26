// Local Clerk fixtures for hosted Playwright journeys.
// Mints RS256 session tokens, serves the Clerk Backend user lookup the Worker
// needs, and supplies a tiny Clerk JS stub so the browser never contacts Clerk.

import { createSign, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import { getFreePort } from "./harness.mjs";

const FRONTEND_API = "clerk.notable-fixture.test";

export const HOSTED_FIXTURE_ISSUER = "https://clerk.hosted-settings.test";
export const HOSTED_FIXTURE_SECRET = "sk_test_hosted_settings_fixture_not_a_real_secret";
export const HOSTED_OWNER_GITHUB_ID = "9001";

function encodePublishableKey(frontendApi) {
  const encoded = Buffer.from(`${frontendApi}$`, "utf8").toString("base64").replace(/=+$/, "");
  return `pk_test_${encoded}`;
}

export const HOSTED_FIXTURE_PUBLISHABLE_KEY = encodePublishableKey(FRONTEND_API);

function clerkUserJson(account) {
  return {
    id: account.clerkUserId,
    object: "user",
    password_enabled: false,
    totp_enabled: false,
    backup_code_enabled: false,
    two_factor_enabled: false,
    banned: false,
    locked: false,
    created_at: 1,
    updated_at: 1,
    image_url: account.imageUrl,
    has_image: Boolean(account.imageUrl),
    primary_email_address_id: null,
    primary_phone_number_id: null,
    primary_web3_wallet_id: null,
    last_sign_in_at: 1,
    external_id: null,
    username: account.githubLogin,
    first_name: account.githubLogin,
    last_name: "",
    public_metadata: {},
    private_metadata: {},
    unsafe_metadata: {},
    email_addresses: [],
    phone_numbers: [],
    web3_wallets: [],
    external_accounts: [
      {
        id: `idn_${account.clerkUserId}`,
        object: "external_account",
        provider: "oauth_github",
        identification_id: `idn_${account.clerkUserId}`,
        provider_user_id: account.githubId,
        approved_scopes: "read:user",
        email_address: `${account.githubLogin}@users.noreply.github.test`,
        first_name: account.githubLogin,
        last_name: "",
        image_url: account.imageUrl,
        username: account.githubLogin,
        phone_number: null,
        public_metadata: {},
        label: null,
        verification: { status: "verified", strategy: "oauth_github" },
      },
    ],
    enterprise_accounts: [],
    last_active_at: 1,
    create_organization_enabled: false,
    create_organizations_limit: 0,
    delete_self_enabled: true,
    legal_accepted_at: null,
    locale: null,
  };
}

function clerkJsStub(controlUrl) {
  return `(() => {
  const controlUrl = ${JSON.stringify(controlUrl)};
  const listeners = new Set();
  const clerk = {
    loaded: false,
    user: null,
    session: null,
    client: null,
    isSignedIn: false,
    __internal_lastEmittedResources: null,
    __internal_state: null,
    addListener(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit() {
      const resources = { client: this.client, user: this.user, session: this.session };
      this.__internal_lastEmittedResources = resources;
      this.__internal_state = resources;
      this.isSignedIn = Boolean(this.user && this.session);
      for (const listener of listeners) listener(resources);
    },
    setSessionCookie(token) {
      if (token) document.cookie = "__session=" + token + "; path=/; SameSite=Lax";
      else document.cookie = "__session=; path=/; Max-Age=0; SameSite=Lax";
    },
    applySession(payload) {
      if (payload && payload.signedIn && payload.clerkUserId && payload.token) {
        this.user = { id: payload.clerkUserId };
        this.session = {
          id: "sess_" + payload.clerkUserId,
          status: "active",
          lastActiveToken: { jwt: { claims: {} } },
          getToken: async () => payload.token,
        };
        this.setSessionCookie(payload.token);
      } else {
        this.user = null;
        this.session = null;
        this.setSessionCookie(null);
      }
      this.emit();
    },
    async refresh() {
      const resp = await fetch(controlUrl + "/control/session");
      this.applySession(await resp.json());
    },
    async load() {
      this.client = {
        signIn: {
          authenticateWithRedirect: async (opts) => {
            const resp = await fetch(controlUrl + "/control/sign-in", { method: "POST" });
            const payload = await resp.json();
            if (payload && payload.canceled) {
              this.applySession({ signedIn: false });
              window.location.assign("/login?canceled=1");
              return;
            }
            this.applySession(payload);
            const next = (opts && (opts.redirectUrlComplete || opts.redirectUrl)) || "/dashboard";
            window.location.assign(next);
          },
        },
      };
      await this.refresh();
      this.loaded = true;
      this.emit();
    },
    async signOut(opts) {
      await fetch(controlUrl + "/control/sign-out", { method: "POST" });
      this.applySession({ signedIn: false });
      const redirect = opts && opts.redirectUrl;
      if (redirect) window.location.assign(redirect);
    },
  };
  window.Clerk = clerk;
})();`;
}

const UI_STUB = "window.__internal_ClerkUICtor = function ClerkUI() {};";

export async function startHostedClerkFixture(accounts) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwtKey = publicKey.export({ type: "spki", format: "pem" }).toString().replace(/\n/g, "\\n");
  const accountMap = new Map(accounts.map((account) => [account.clerkUserId, account]));
  let currentUserId = accounts[0]?.clerkUserId ?? null;
  let signedIn = false;
  let nextSignIn = "success";
  let origin = "http://localhost";
  const port = await getFreePort();
  const controlUrl = `http://127.0.0.1:${port}`;

  function signJwt(payload) {
    const header = Buffer.from(
      JSON.stringify({ alg: "RS256", typ: "JWT", cat: "cl_B7d4PD111AAA" }),
    ).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${body}`);
    const signature = signer.sign(privateKey).toString("base64url");
    return `${header}.${body}.${signature}`;
  }

  function sessionToken(clerkUserId) {
    const now = Math.floor(Date.now() / 1000);
    return signJwt({
      sub: clerkUserId,
      iss: HOSTED_FIXTURE_ISSUER,
      azp: origin,
      iat: now,
      nbf: now - 5,
      exp: now + 3600,
      sid: `sess_${clerkUserId}`,
    });
  }

  function cors(res) {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type");
  }

  function json(res, status, body) {
    cors(res);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  function sessionPayload() {
    if (!signedIn || !currentUserId) return { signedIn: false, clerkUserId: currentUserId };
    return {
      signedIn: true,
      clerkUserId: currentUserId,
      token: sessionToken(currentUserId),
    };
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", controlUrl);
    if (req.method === "OPTIONS") {
      cors(res);
      res.writeHead(204);
      res.end();
      return;
    }
    const userMatch = /^\/v1\/users\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && userMatch) {
      const account = accountMap.get(decodeURIComponent(userMatch[1]));
      if (!account) {
        json(res, 404, { errors: [{ message: "not found" }] });
        return;
      }
      json(res, 200, clerkUserJson(account));
      return;
    }
    if (req.method === "GET" && url.pathname === "/control/session") {
      json(res, 200, sessionPayload());
      return;
    }
    if (req.method === "POST" && url.pathname === "/control/sign-in") {
      if (nextSignIn === "cancel") {
        nextSignIn = "success";
        signedIn = false;
        json(res, 200, { signedIn: false, canceled: true, clerkUserId: currentUserId });
        return;
      }
      signedIn = Boolean(currentUserId);
      json(res, 200, sessionPayload());
      return;
    }
    if (req.method === "POST" && url.pathname === "/control/sign-out") {
      signedIn = false;
      json(res, 200, sessionPayload());
      return;
    }
    json(res, 404, { errors: [{ message: "not found" }] });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });

  return {
    frontendApi: FRONTEND_API,
    controlUrl,
    apiUrl: controlUrl,
    publishableKey: HOSTED_FIXTURE_PUBLISHABLE_KEY,
    jwtKey,
    issuer: HOSTED_FIXTURE_ISSUER,
    secret: HOSTED_FIXTURE_SECRET,
    setOrigin(nextOrigin) {
      origin = nextOrigin;
    },
    setCurrentUser(clerkUserId) {
      currentUserId = clerkUserId;
      signedIn = false;
      nextSignIn = "success";
    },
    setNextSignIn(result) {
      nextSignIn = result === "cancel" ? "cancel" : "success";
    },
    sessionToken,
    clerkJsStub: () => clerkJsStub(controlUrl),
    uiStub: () => UI_STUB,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export async function installHostedClerkRoutes(context, fixture) {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  await context.route(`https://${fixture.frontendApi}/**`, async (route) => {
    const url = route.request().url();
    if (url.includes("/npm/@clerk/clerk-js@") && url.includes("clerk.browser.js")) {
      await route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: fixture.clerkJsStub(),
      });
      return;
    }
    if (url.includes("/npm/@clerk/ui@") && url.includes("ui.browser.js")) {
      await route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: fixture.uiStub(),
      });
      return;
    }
    await route.fulfill({ status: 204, body: "" });
  });
  await context.route("https://avatars.githubusercontent.test/**", async (route) => {
    await route.fulfill({ status: 200, contentType: "image/png", body: png });
  });
}
