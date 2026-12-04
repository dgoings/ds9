import { readItem } from "../keychain.ts";
import type { Runner } from "../proc.ts";

export const DOCKER_ITEMS = { username: "ds9-docker-username", token: "ds9-docker-pat" } as const;

// DS9_DOCKER_USERNAME and DS9_DOCKER_TOKEN; else, on macOS, the two keychain items; else nothing.
export async function dockerCredentials(
  env: Record<string, string | undefined>, runner: Runner, platform: string = process.platform,
): Promise<{ username: string; token: string } | undefined> {
  const username = env.DS9_DOCKER_USERNAME;
  const token = env.DS9_DOCKER_TOKEN;
  if (username !== undefined && username !== "" && token !== undefined && token !== "") return { username, token };
  if (platform !== "darwin") return undefined;
  const u = await readItem(runner, DOCKER_ITEMS.username);
  const t = u === undefined ? undefined : await readItem(runner, DOCKER_ITEMS.token);
  return u !== undefined && t !== undefined ? { username: u, token: t } : undefined;
}

