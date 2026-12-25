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

  it("keeps hosted local development and self-hosted production deploys", () => {
    expect(scripts["build:hosted"]).toBe("tsc -b && vite build --mode hosted");
    expect(scripts["dev:hosted"]).toBe("node scripts/dev-hosted.mjs");
    expect(scripts["db:migrate:hosted:local"]).toContain("--local");
    expect(read("scripts/dev-hosted.mjs")).toContain('"--local"');
    expect(scripts["deploy:production"]).toBe(
      "pnpm run build && wrangler deploy --config wrangler.production.toml",
    );
    expect(scripts["db:migrate:production:remote"]).toBe(
      "wrangler d1 migrations apply DB --config wrangler.production.toml --remote",
    );

    const workflow = withoutComments(read(".github/workflows/deploy.yml"));
    expect(workflow).toContain("wrangler deploy --config wrangler.production.toml");
    expect(workflow).not.toMatch(/wrangler\.hosted\.toml|deploy:hosted/);
  });
});
