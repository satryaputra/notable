#!/usr/bin/env node
// Keep the existing workspace accessible until hosted sign-in and Owner
// linking are ready on the production site.
// This script never builds, authenticates or contacts Cloudflare.

// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stderr
console.error(
  [
    "Hosted deployment is disabled until GitHub sign-in and Owner linking are ready.",
    "Verify D1 and R2 backups and the original Owner account before switching the existing site.",
    "Use `pnpm dev:hosted` for local hosted mode and `pnpm build:hosted` to build.",
  ].join("\n"),
);
process.exit(1);
