import type { Runner } from "../proc.ts";
import type { TailscaleCredentials } from "./api.ts";

const ID_ITEM = "ds9-tailscale-oauth-id";
const SECRET_ITEM = "ds9-tailscale-oauth-secret";
const KEYCHAIN_LIMIT_MS = 15_000;

// DS9_TAILSCALE_OAUTH_ID and DS9_TAILSCALE_OAUTH_SECRET; else, on macOS, the two keychain items; else undefined.
export async function tailscaleCredentials(
  env: Record<string, string | undefined>, runner: Runner, platform: string = process.platform,
): Promise<TailscaleCredentials | undefined> {
  const id = env.DS9_TAILSCALE_OAUTH_ID;
  const secret = env.DS9_TAILSCALE_OAUTH_SECRET;
  if (id !== undefined && id !== "" && secret !== undefined && secret !== "") return { id, secret };
  if (platform !== "darwin") return undefined;
  const read = async (item: string): Promise<string | undefined> => {
    try {
      const r = await runner(["security", "find-generic-password", "-s", item, "-w"], { timeoutMs: KEYCHAIN_LIMIT_MS });
      const value = r.stdout.trim();
      return r.code === 0 && value !== "" ? value : undefined;
    } catch { return undefined; }
  };
  const fromId = await read(ID_ITEM);
  const fromSecret = fromId === undefined ? undefined : await read(SECRET_ITEM);
  return fromId !== undefined && fromSecret !== undefined ? { id: fromId, secret: fromSecret } : undefined;
}
