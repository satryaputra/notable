import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// During `vite dev` we proxy /api, /sites, and /shared to a locally-running
// Worker (`wrangler dev`). /sites and /shared serve signed static-site
// asset bundles (owner-minted and share-token-minted respectively); see
// worker/routes/render.ts. In production the Worker serves the built SPA
// directly via the [assets] binding.
//
// Normal development uses Vite :3838 -> Worker :8888 and builds to ./dist.
// Hosted local development (`pnpm dev:hosted`) uses mode=hosted:
// Vite :5113 -> Worker :8813 (isolated data under .wrangler/hosted) and
// `pnpm build:hosted` writes ./dist-hosted.
//
// Hosted dev deliberately ignores WORKER_ORIGIN so a developer's normal
// self-hosted override can never point the hosted client at the self-hosted
// local Worker/data. In hosted mode the proxy preserves the browser's Host
// header (changeOrigin: false) so the Worker sees the same origin the
// browser used (`http://localhost:5113` by default).
export default defineConfig(({ mode }) => {
  const hosted = mode === "hosted";
  const workerPort = process.env.NOTABLE_WORKER_PORT ?? (hosted ? "8813" : "8888");
  const devPort = Number(process.env.NOTABLE_DEV_PORT ?? (hosted ? "5113" : "3838"));
  const workerOrigin = hosted
    ? `http://127.0.0.1:${workerPort}`
    : (process.env.WORKER_ORIGIN ?? `http://127.0.0.1:${workerPort}`);
  const proxyTarget = {
    target: workerOrigin,
    changeOrigin: !hosted,
  };

  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
      },
    },
    server: {
      fs: {
        deny: [
          ".env",
          ".env.*",
          "*.{crt,pem,key,p12,pfx,cer,der}",
          ".npmrc",
          ".yarnrc.yml",
          "**/.git/**",
          ".dev.vars",
          ".dev.vars.*",
          "**/.clerk/**",
        ],
      },
      port: devPort,
      strictPort: true,
      proxy: {
        "/api": proxyTarget,
        "/sites": proxyTarget,
        "/shared": proxyTarget,
        "/public-sites": proxyTarget,
      },
    },
    define: {
      // Excalidraw expects this to be set; using "production" silences its dev warning
      // when running the prod build. In `vite dev` Vite will override it to "development".
      "process.env.IS_PREACT": JSON.stringify("false"),
    },
    build: {
      outDir: hosted ? "dist-hosted" : "dist",
      sourcemap: true,
      // Excalidraw is large; bumping the warning limit avoids noise.
      chunkSizeWarningLimit: 2000,
    },
  };
});
