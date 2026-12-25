// Public client configuration.
//
// Exposes only the non-secret deployment settings the browser needs to know
// how to render. Never includes credentials, secrets, bindings or raw env.

import { Hono } from "hono";
import { publicDeploymentConfig, resolveDeploymentConfig } from "../deployment";
import { errorResponse, jsonResponse } from "../lib/responses";
import type { AppEnv } from "../middleware/types";

const r = new Hono<AppEnv>();

r.get("/", (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok) return errorResponse(503, "deployment configuration invalid");
  const published = publicDeploymentConfig(deployment.config);
  if (deployment.config.mode !== "hosted") return jsonResponse(published);
  return jsonResponse({
    ...published,
    clerkPublishableKey: c.env.CLERK_PUBLISHABLE_KEY?.trim() || null,
  });
});

export default r;
