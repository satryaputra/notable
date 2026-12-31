import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

function read(relative: string): string {
  return readFileSync(path.join(ROOT, relative), "utf8");
}

function withoutComments(source: string): string {
  return source
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;

describe("wrangler.hosted.toml is local-development only", () => {
  const raw = read("wrangler.hosted.toml");
  const toml = withoutComments(raw);
  const production = withoutComments(read("wrangler.production.toml"));

  it("has no public routes and does not reuse production resources", () => {
    expect(toml).not.toMatch(/\[\[?routes?\]\]?|custom_domain|zone_/);
    expect(toml).toMatch(/^workers_dev\s*=\s*false/m);
    expect(toml).toMatch(/^preview_urls\s*=\s*false/m);
    expect(raw).not.toMatch(/satryaputra/i);

    const hostedName = /^name\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
    const productionName = /^name\s*=\s*"([^"]+)"/m.exec(production)?.[1];
    const hostedDbId = /^database_id\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
    const productionDbId = /^database_id\s*=\s*"([^"]+)"/m.exec(production)?.[1];
    expect(hostedName).toBe("notable-hosted-local");
    expect(hostedName).not.toBe(productionName);
    expect(hostedDbId).toBe("00000000-0000-0000-0000-000000000000");
    expect(hostedDbId).not.toBe(productionDbId);
    expect(toml).toMatch(/^bucket_name\s*=\s*"notable-hosted-local"/m);
    expect(toml).not.toContain('bucket_name = "notable"');
  });

  it("keeps hosted mode closed on the local loopback origin", () => {
    expect(toml).toMatch(/^DEPLOYMENT_MODE\s*=\s*"hosted"/m);
    expect(toml).toMatch(/^REGISTRATION_ENABLED\s*=\s*"false"/m);
    expect(toml).toMatch(/^HOSTED_DOMAIN\s*=\s*"http:\/\/localhost:5113"/m);
  });
});

describe("package scripts cannot deploy hosted or touch remote hosted resources", () => {
  it("hosted wrangler scripts are local-only and remote hosted scripts are gone", () => {
    for (const [name, command] of Object.entries(scripts)) {
      if (!command.includes("wrangler.hosted.toml")) continue;
      expect(command, name).toMatch(/--local/);
      expect(command, name).not.toMatch(/--remote|wrangler\s+deploy/);
    }
    expect(scripts["db:migrate:hosted:remote"]).toBeUndefined();
    expect(scripts["db:migrations:list:hosted:remote"]).toBeUndefined();
  });

  it("deploy:hosted refuses to run", () => {
    const command = scripts["deploy:hosted"];
    expect(command).toBe("node scripts/hosted-deploy-disabled.mjs");

    const result = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts/hosted-deploy-disabled.mjs")],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/hosted deployment is disabled/i);
  });

  it("keeps hosted local development and self-hosted production rollback scripts", () => {
    expect(scripts["build:hosted"]).toBe("tsc -b && vite build --mode hosted");
    expect(scripts["dev:hosted"]).toBe("node scripts/dev-hosted.mjs");
    expect(scripts["db:migrate:hosted:local"]).toContain("--local");
    expect(read("scripts/dev-hosted.mjs")).toContain('"--local"');
    // The self-hosted production config stays for rollback and manual
    // migrations; it is no longer auto-deployed from main.
    expect(scripts["deploy:production"]).toBe(
      "pnpm run build && wrangler deploy --config wrangler.production.toml",
    );
    expect(scripts["db:migrate:production:remote"]).toBe(
      "wrangler d1 migrations apply DB --config wrangler.production.toml --remote",
    );
  });
});

describe("hosted production release is main-only and gated", () => {
  const hostedProd = withoutComments(read("wrangler.hosted.production.toml"));
  const workflow = withoutComments(read(".github/workflows/deploy.yml"));

  it("reuses production bindings in hosted mode with registration closed", () => {
    expect(hostedProd).toMatch(/^name\s*=\s*"notable"/m);
    expect(hostedProd).toContain('pattern = "notable.satryaputra.com"');
    expect(hostedProd).toContain("custom_domain = true");
    expect(hostedProd).toContain('bucket_name = "notable"');
    expect(hostedProd).toContain('database_id = "0488cecf-9f79-4338-b01b-0df1821cdb05"');
    expect(hostedProd).toMatch(/^DEPLOYMENT_MODE\s*=\s*"hosted"/m);
    expect(hostedProd).toContain('HOSTED_DOMAIN = "https://notable.satryaputra.com"');
    expect(hostedProd).toMatch(/^REGISTRATION_ENABLED\s*=\s*"false"/m);
    expect(hostedProd).toMatch(/^run_worker_first\s*=\s*true/m);
    expect(hostedProd).toContain('directory = "./dist-hosted"');
  });

  it("commits no Clerk or owner credentials", () => {
    expect(hostedProd).not.toMatch(/CLERK_|OWNER_GITHUB_ID\s*=/);
  });

  it("checks main pushes and requires confirmations for manual releases", () => {
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toMatch(/push:\s+branches: \[main\]/);
    expect(workflow).toContain("github.event_name == 'push'");
    expect(workflow).toContain("github.event_name == 'workflow_dispatch' && inputs.ref");
    expect(workflow).toContain("needs: checks");
    expect(workflow).toContain("pnpm typecheck");
    expect(workflow).toContain("status=success&per_page=1");
    expect(workflow).toContain(
      'git diff --quiet "$previous" "$GITHUB_SHA" -- drizzle/ wrangler.hosted.production.toml',
    );
    expect(workflow).toContain('.registrationEnabled | select(type == "boolean")');
    expect(workflow).toContain("name: production");
    expect(workflow).toContain("github.ref == 'refs/heads/main'");
    expect(workflow).toContain("inputs.ref == github.sha");
    expect(workflow).toContain("git ls-remote --exit-code origin refs/heads/main");
    expect(workflow).toContain("--secrets-file");
    expect(workflow).not.toContain("wrangler secret put");
    expect(workflow).toContain("inputs.confirm_backup");
    expect(workflow).toContain("inputs.registration");
    expect(workflow).toContain("default: select");
    expect(workflow).toContain("open) echo 'REGISTRATION_ENABLED=true'");
    expect(workflow).toContain("closed) echo 'REGISTRATION_ENABLED=false'");
    expect(workflow).toContain('--var "REGISTRATION_ENABLED:$REGISTRATION_ENABLED"');
    expect(workflow).toContain("inputs.confirm_migrations_applied");
  });

  it("builds hosted with draw.io, skips remote migrations and requires hosted vars", () => {
    expect(workflow).toContain("pnpm drawio:assets");
    expect(workflow).toContain("pnpm build:hosted");
    expect(workflow).not.toMatch(/db:migrate|migrations apply/);
    expect(workflow).toContain("wrangler deploy --config wrangler.hosted.production.toml");
    expect(workflow).toContain("secrets.CLOUDFLARE_API_TOKEN");
    expect(workflow).toContain("secrets.CLOUDFLARE_ACCOUNT_ID");
    expect(workflow).toContain("HOSTED_CLERK_SECRET_KEY");
    expect(workflow).toContain("HOSTED_OWNER_GITHUB_ID");
  });
});
