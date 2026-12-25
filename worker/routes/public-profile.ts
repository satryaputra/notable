import { Hono } from "hono";
import { resolveDeploymentConfig } from "../deployment";
import {
  loadPublicProfile,
  loadPublicPublishedItem,
  loadPublicThumbFile,
  PUBLIC_UNAVAILABLE,
  publicProfileJson,
} from "../hosted-profile";
import { normalizeHostedUsername } from "../hosted-username";
import { errorResponse, jsonResponse, r2ThumbKey, serveR2WithCache } from "../lib/responses";
import type { AppEnv } from "../middleware/types";

const r = new Hono<AppEnv>();

function unavailable() {
  return errorResponse(404, PUBLIC_UNAVAILABLE);
}

async function profileJson(env: AppEnv["Bindings"], username: string | null) {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const profile = await loadPublicProfile(env, username);
  if (!profile) return unavailable();
  const response = jsonResponse(publicProfileJson(profile));
  response.headers.set("cache-control", "public, max-age=0, must-revalidate");
  return response;
}

r.get("/", async (c) => profileJson(c.env, null));

r.get("/:username/items/:slug", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const item = await loadPublicPublishedItem(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
    c.req.param("slug"),
  );
  if (!item) return unavailable();
  const response = jsonResponse({
    username: item.username,
    avatarUrl: item.avatarUrl,
    slug: item.slug,
    name: item.name,
    type: item.type,
    kind: item.kind,
    canonicalPath: item.canonicalPath,
  });
  response.headers.set("cache-control", "public, max-age=0, must-revalidate");
  return response;
});

r.get("/:username/thumbs/:fileId", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const file = await loadPublicThumbFile(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
    c.req.param("fileId"),
  );
  if (!file) return unavailable();
  return serveR2WithCache(c.env, null, c.req.raw, r2ThumbKey(file.id), { cache: false });
});

r.get("/:username", async (c) =>
  profileJson(c.env, normalizeHostedUsername(c.req.param("username"))),
);

export default r;
