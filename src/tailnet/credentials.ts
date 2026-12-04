import { readItem } from "../keychain.ts";
import type { Runner } from "../proc.ts";
import type { TailscaleCredentials } from "./api.ts";

export const TAILSCALE_ITEMS = { id: "ds9-tailscale-oauth-id", secret: "ds9-tailscale-oauth-secret" } as const;

// DS9_TAILSCALE_OAUTH_ID and DS9_TAILSCALE_OAUTH_SECRET; else, on macOS, the two keychain items; else undefined.
export async function tailscaleCredentials(
  env: Record<string, string | undefined>, runner: Runner, platform: string = process.platform,
): Promise<TailscaleCredentials | undefined> {
  const id = env.DS9_TAILSCALE_OAUTH_ID;
  const secret = env.DS9_TAILSCALE_OAUTH_SECRET;
  if (id !== undefined && id !== "" && secret !== undefined && secret !== "") return { id, secret };
  if (platform !== "darwin") return undefined;
  const fromId = await readItem(runner, TAILSCALE_ITEMS.id);
  const fromSecret = fromId === undefined ? undefined : await readItem(runner, TAILSCALE_ITEMS.secret);
  return fromId !== undefined && fromSecret !== undefined ? { id: fromId, secret: fromSecret } : undefined;
}
