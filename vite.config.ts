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
export default defineConfig(({ mode }) => {
  const hosted = mode === "hosted";
  const workerPort = process.env.NOTABLE_WORKER_PORT ?? (hosted ? "8813" : "8888");
  const devPort = Number(process.env.NOTABLE_DEV_PORT ?? (hosted ? 5113 : 3838));
  const workerOrigin = process.env.WORKER_ORIGIN ?? `http://127.0.0.1:${workerPort}`;

  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
      },
    },
    server: {
      port: devPort,
      strictPort: true,
      proxy: {
        "/api": {
          target: workerOrigin,
          changeOrigin: true,
        },
        "/sites": {
          target: workerOrigin,
          changeOrigin: true,
        },
        "/shared": {
          target: workerOrigin,
          changeOrigin: true,
        },
      },
    },
    define: {
      // Non-secret deployment mode baked into the client build. The Worker's
      // runtime deployment mode remains authoritative; this is only for
      // build-time UI defaults.
      __DEPLOYMENT_MODE__: JSON.stringify(hosted ? "hosted" : "self-hosted"),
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
