import { resolveDeploymentConfig } from "./deployment";
import type { Env } from "./types";

export async function hostedAccountIsActive(env: Env, userId: string): Promise<boolean> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok) return false;
  if (deployment.config.mode !== "hosted") return true;

  const user = await env.DB.prepare("SELECT disabled FROM users WHERE id = ?")
    .bind(userId)
    .first<{ disabled: number }>();
  return user !== null && !user.disabled;
}
