#!/usr/bin/env node
// Guard for `pnpm deploy:hosted`. Hosted deployment is disabled until the
// official hosted infrastructure is provisioned and explicitly approved.
// This script never builds, authenticates or contacts Cloudflare.

// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stderr
console.error(
  [
    "Hosted deployment is disabled.",
    "wrangler.hosted.toml is local-development only (no routes, placeholder D1/R2).",
    "Use `pnpm dev:hosted` for local hosted mode and `pnpm build:hosted` to build.",
    "Self-hosted production deploys use `pnpm deploy:production` (wrangler.production.toml).",
  ].join("\n"),
);
process.exit(1);
