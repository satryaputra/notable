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
  return jsonResponse(publicDeploymentConfig(deployment.config));
});

export default r;
