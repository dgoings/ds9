import type { Runner } from "../proc.ts";

const KEYCHAIN = { username: "ds9-docker-username", token: "ds9-docker-pat" };
// A keychain that asks for a password would wait for good, under launchd too. A read that takes longer is a missing item.
const KEYCHAIN_LIMIT_MS = 15_000;

// DS9_DOCKER_USERNAME and DS9_DOCKER_TOKEN; else, on macOS, the two keychain items; else nothing.
export async function dockerCredentials(
  env: Record<string, string | undefined>, runner: Runner, platform: string = process.platform,
): Promise<{ username: string; token: string } | undefined> {
  const username = env.DS9_DOCKER_USERNAME;
  const token = env.DS9_DOCKER_TOKEN;
  if (username !== undefined && username !== "" && token !== undefined && token !== "") return { username, token };
  if (platform !== "darwin") return undefined;
  const read = async (service: string): Promise<string | undefined> => {
    try {
      const r = await runner(["security", "find-generic-password", "-s", service, "-w"], { timeoutMs: KEYCHAIN_LIMIT_MS });
      const value = r.stdout.trim();
      return r.code === 0 && value !== "" ? value : undefined;
    } catch { return undefined; }
  };
  const u = await read(KEYCHAIN.username);
  const t = u === undefined ? undefined : await read(KEYCHAIN.token);
  return u !== undefined && t !== undefined ? { username: u, token: t } : undefined;
}

const CLAUDE_ITEM = "ds9-claude-token";

// CLAUDE_CODE_OAUTH_TOKEN; else, on macOS, the keychain item ds9-claude-token; else undefined.
export async function claudeToken(
  env: Record<string, string | undefined>, runner: Runner, platform: string = process.platform,
): Promise<string | undefined> {
  const fromEnv = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  if (platform !== "darwin") return undefined;
  try {
    const r = await runner(["security", "find-generic-password", "-s", CLAUDE_ITEM, "-w"], { timeoutMs: KEYCHAIN_LIMIT_MS });
    const value = r.stdout.trim();
    return r.code === 0 && value !== "" ? value : undefined;
  } catch { return undefined; }
}
