// Deployment-mode guards for routes that only exist in self-hosted mode.
//
// Hosted mode supports only hosted identity providers (Clerk/GitHub); local
// password login, invite acceptance and password changes must fail closed.
// Invalid deployment configuration also fails closed rather than silently
// falling back to self-hosted auth.

import type { MiddlewareHandler } from "hono";
import { localAuthAllowed } from "../deployment";
import { errorResponse } from "../lib/responses";
import type { AppEnv } from "./types";

export const requireSelfHostedLocalAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!localAuthAllowed(c.env)) {
    return errorResponse(403, "local authentication is disabled in hosted mode");
  }
  await next();
};
