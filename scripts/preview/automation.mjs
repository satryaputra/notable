import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTrustedAuthor } from "./build-gate.mjs";
import { createResources, PREVIEW_WORKER_NAME } from "./cloud-resources.mjs";
import { reconcile } from "./control.mjs";
import { sourceForPr } from "./github-source.mjs";
import { eligibility, MAX_PREVIEWS, OWNER_REPO, occupiesCapacity } from "./policy.mjs";
import { publish } from "./publish.mjs";
import { previewResourceNames } from "./seed.mjs";
import { isAccessLoginRedirect, isVersionHost } from "./smoke.mjs";
import { validateArtifact } from "./validate-artifact.mjs";

const repo = `https://api.github.com/repos/${OWNER_REPO}`;
const statePath = "/r2/buckets/notable-preview-control/objects/state-v1.json";
async function http(url, token, method = "GET", body, headers = {}, binary = false) {
  const response = await fetch(url, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(60000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
    body:
      body === undefined || typeof body === "string" || body instanceof Uint8Array
        ? body
        : JSON.stringify(body),
  });
  if (!response.ok)
    throw Object.assign(Error(`HTTP ${response.status}`), { status: response.status });
  if (binary) {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 65536) throw Error("Oversized synthetic object");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  return response.json();
}
async function pages(request, path) {
  const items = [];
  for (let page = 1; page <= 100; page++) {
    const batch = await request(
      `${path + (path.includes("?") ? "&" : "?")}per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch)) throw Error("Invalid page");
    items.push(...batch);
    if (batch.length < 100) return items;
  }
  throw Error("Truncated GitHub list");
}
async function access(host) {
  const response = await fetch(`https://${host}/`, {
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  if (!isAccessLoginRedirect(response, host)) throw Error("Access challenge missing");
}
async function download(id, token, dir) {
  const redirect = await fetch(`${repo}/actions/artifacts/${id}/zip`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
  });
  const url = new URL(redirect.headers.get("location"));
  if (redirect.status !== 302 || url.protocol !== "https:" || url.username || url.password)
    throw Error("Invalid artifact redirect");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw Error("Artifact unavailable");
  const archive = join(dir, "artifact.zip"),
    target = join(dir, "artifact");
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 256 * 1024 ** 2) throw Error("Oversized archive");
    writeFileSync(archive, chunk, { flag: "a" });
  }
  execFileSync(
    process.platform === "win32" ? "python" : "python3",
    ["-I", join(import.meta.dirname, "extract.py"), archive, target],
    {
      stdio: "ignore",
      timeout: 120000,
    },
  );
  return target;
}
function stableValue(value) {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableValue(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
function sameBuild(a, b) {
  return Boolean(
    a && b && a.artifactId === b.artifactId && stableValue(a.expected) === stableValue(b.expected),
  );
}

export function verifyDeployment(result, bindings, sha) {
  const live = result?.env;
  if (
    live?.DB?.type !== "d1" ||
    live.DB.database_id !== bindings.databaseId ||
    live.R2?.type !== "r2_bucket" ||
    live.R2.bucket_name !== bindings.bucketName ||
    live.PREVIEW_SHA?.text !== sha ||
    live.HOSTED_DOMAIN?.text !== `https://${bindings.host}` ||
    !Array.isArray(result.urls) ||
    result.urls.length !== 1
  )
    throw Error("Unexpected preview deployment");
  const url = new URL(result.urls[0]);
  if (!isVersionHost(url.hostname) || url.href !== `https://${url.hostname}/`)
    throw Error("Unexpected version origin");
  return url.hostname;
}

export async function automate(env, run) {
  if (
    env.PREVIEW_ENABLED !== "true" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_REPOSITORY !== OWNER_REPO ||
    !env.GH_TOKEN ||
    !env.CLOUDFLARE_API_TOKEN ||
    !/^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID)
  )
    throw Error("Untrusted environment");
  const base = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
  const request = (path, method, body) => http(repo + path, env.GH_TOKEN, method, body);
  const cf = async (method, path, body, headers) => {
    const result = await http(base + path, env.CLOUDFLARE_API_TOKEN, method, body, headers);
    if (result.success !== true) throw Error("Cloudflare operation failed");
    return result;
  };
  const resources = createResources({ api: cf });
  const current = async () => {
    if ((await request("/commits/main")).sha !== env.GITHUB_SHA)
      throw Error("Trusted branch changed");
  };
  await current();
  // Require an explicitly initialized private ledger. Never infer free capacity from a missing object.
  const state = await http(base + statePath, env.CLOUDFLARE_API_TOKEN);
  if (
    !Array.isArray(state) ||
    new Set(state.map((r) => r.prNumber)).size !== state.length ||
    state.filter(occupiesCapacity).length > MAX_PREVIEWS
  )
    throw Error("Invalid preview ledger");
  for (const row of state) {
    previewResourceNames(row.prNumber);
    if (row.status === "probe" && row.prNumber === 1 && Number.isSafeInteger(row.createdAt))
      continue;
    if (
      ![
        "queued",
        "provisioning",
        "active",
        "paused",
        "failed",
        "pending-cleanup",
        "destroyed",
      ].includes(row.status) ||
      !/^([a-f0-9]{40})$/.test(row.sha) ||
      !/^([a-f0-9]{40})$/.test(row.head) ||
      (occupiesCapacity(row) && !Number.isSafeInteger(row.expiresAt))
    )
      throw Error("Invalid preview entry");
  }
  const revision = createHash("sha256");
  for (const file of readdirSync("drizzle")
    .filter((x) => x.endsWith(".sql"))
    .sort())
    revision.update(file).update(readFileSync(join("drizzle", file)));
  const open = await pages(request, "/pulls?state=open&base=main&sort=created&direction=asc");
  const candidates = open
    .filter(
      (pr) =>
        pr.head?.repo?.full_name === OWNER_REPO &&
        !pr.draft &&
        isTrustedAuthor(pr.author_association, pr.user),
    )
    .map((pr) => pr.number);
  const source = (prNumber) => sourceForPr({ prNumber, request });
  const recheck = async (n, build) => {
    await current();
    const fresh = await source(n);
    if (!sameBuild(fresh, build)) throw Error("Stale build");
  };
  const stageBuild = async (n, build) => {
    const dir = mkdtempSync(join(tmpdir(), "notable-run-"));
    let staged;
    let cleaned = false;
    const handle = {
      build: { artifactId: build.artifactId, expected: structuredClone(build.expected) },
      staged: null,
      cleanup() {
        if (cleaned) return;
        cleaned = true;
        if (staged) rmSync(staged.stagingDir, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      },
    };
    try {
      const artifactDir = await download(build.artifactId, env.GH_TOKEN, dir);
      staged = validateArtifact({ artifactDir, expected: build.expected });
      handle.staged = staged;
      await recheck(n, build);
      return handle;
    } catch (error) {
      handle.cleanup();
      throw error;
    }
  };
  let saved = JSON.stringify(state);
  const io = {
    state,
    candidates,
    source,
    now: Date.now(),
    revision: revision.digest("hex"),
    async save(rows) {
      const next = JSON.stringify(rows);
      if (saved === next) return;
      await cf("PUT", statePath, next);
      saved = next;
    },
    async disposition(n) {
      const pr = await request(`/pulls/${n}`);
      if (pr.number !== n || !["open", "closed"].includes(pr.state)) throw Error("Invalid PR");
      const head = typeof pr.head?.sha === "string" ? pr.head.sha : undefined;
      if (pr.state === "closed") return { reason: "closed", head };
      const files = (await pages(request, `/pulls/${n}/files`)).map((x) => x.filename);
      return {
        reason: eligibility({
          pr,
          files,
          enabled: true,
          trusted: isTrustedAuthor(pr.author_association, pr.user),
          ciPassed: true,
        }).eligible
          ? "open"
          : "paused",
        head,
      };
    },
    async comment(n, body) {
      const path = `/issues/${n}/comments`;
      const existing = (await pages(request, path)).find(
        (x) =>
          x.user?.login === "github-actions[bot]" &&
          x.body?.startsWith("<!-- notable-preview:v1 -->"),
      );
      if (!existing) await request(path, "POST", { body });
      else if (existing.body !== body)
        await request(`/issues/comments/${existing.id}`, "PATCH", { body });
    },
    async cleanup(n) {
      await current();
      await resources.cleanup(n);
    },
    async stage(n, build) {
      return stageBuild(n, build);
    },
    async discard(handle) {
      handle?.cleanup?.();
    },
    async deploy(n, build, prepared) {
      let handle = prepared;
      try {
        if (handle) {
          if (!sameBuild(handle.build, build)) throw Error("Stale build");
        } else {
          handle = await stageBuild(n, build);
        }
        const host = previewResourceNames(n).host;
        await access(host);
        await recheck(n, build);
        const bindings = await resources.provision(n);
        await publish({
          prNumber: n,
          ...handle.staged,
          expected: build.expected,
          resources: bindings,
          env,
          api: async (method, path, body, headers) => {
            if (method === "GET" && path.startsWith(`/r2/buckets/${bindings.bucketName}/objects/`))
              return http(base + path, env.CLOUDFLARE_API_TOKEN, method, body, headers, true);
            return (await cf(method, path, body, headers)).result;
          },
          beforePublish: () => recheck(n, build),
          run,
        });
        await access(host);
        const latest = await cf(
          "GET",
          `/workers/workers/${PREVIEW_WORKER_NAME}/previews/pr-${n}/deployments/latest`,
        );
        await access(verifyDeployment(latest.result, bindings, build.expected.merge_sha));
        const live = await resources.inspect(n);
        if (
          !live.preview ||
          live.databaseId !== bindings.databaseId ||
          live.bucketName !== bindings.bucketName
        )
          throw Error("Incomplete deployment");
      } finally {
        handle?.cleanup?.();
      }
    },
  };
  const action = env.PREVIEW_ACTION || "sync";
  await reconcile(
    io,
    action === "sync"
      ? {}
      : { action, prNumber: Number(env.PREVIEW_PR), confirm: env.PREVIEW_CONFIRM },
  );
}
if (import.meta.main) await automate(process.env);
