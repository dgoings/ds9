import type { Runner } from "./proc.ts";

// The macOS keychain items DS9 reads, through `security`. Every value goes in and out through this file.
// A keychain that asks for a password would wait for good, under launchd too. A read that takes longer is a missing item.
const KEYCHAIN_LIMIT_MS = 15_000;

// The item's value, or undefined when it is missing, empty or can't be read.
export async function readItem(runner: Runner, service: string): Promise<string | undefined> {
  try {
    const r = await runner(["security", "find-generic-password", "-s", service, "-w"], { timeoutMs: KEYCHAIN_LIMIT_MS });
    const value = r.stdout.trim();
    return r.code === 0 && value !== "" ? value : undefined;
  } catch { return undefined; }
}

// Whether the item is there. Asks for its attributes only, so the value is never read.
export async function hasItem(runner: Runner, service: string): Promise<boolean> {
  try {
    const r = await runner(["security", "find-generic-password", "-s", service], { timeoutMs: KEYCHAIN_LIMIT_MS });
    return r.code === 0;
  } catch { return false; }
}

// The account of the item, when it is there: "" when its account isn't plain text. Undefined when it is missing. Asks
// for its attributes only, so the value is never read. A replace must name this account: `-U` matches on service and
// account, so a different account would add a second item beside the first.
export async function itemAccount(runner: Runner, service: string): Promise<string | undefined> {
  try {
    const r = await runner(["security", "find-generic-password", "-s", service], { timeoutMs: KEYCHAIN_LIMIT_MS });
    if (r.code !== 0) return undefined;
    return /^\s*"acct"<blob>="([^"]*)"\s*$/m.exec(r.stdout)?.[1] ?? "";
  } catch { return undefined; }
}

// What a value may hold to go through `security -i` inside double quotes, with no escaping to get wrong. Tokens,
// client ids, client secrets and Docker usernames all fit.
const SAFE = /^[A-Za-z0-9._~+/=:@-]+$/;
export const storable = (value: string): boolean => SAFE.test(value);

// Adds the item, or replaces it (-U). The command goes to `security -i` on stdin, so the value is never on a command
// line, where `ps` would show it. A failure's message names the item and never holds the value.
export async function storeItem(runner: Runner, service: string, account: string, value: string): Promise<void> {
  if (!storable(value)) throw new Error(`the value for ${service} has characters DS9 can't store (spaces, quotes or backslashes)`);
  if (!SAFE.test(service)) throw new Error(`can't store a keychain item named "${service}"`);
  const who = SAFE.test(account) ? account : "ds9";
  const input = `add-generic-password -U -s "${service}" -a "${who}" -w "${value}"\n`;
  let r;
  try { r = await runner(["security", "-i"], { input, timeoutMs: KEYCHAIN_LIMIT_MS }); } catch {
    throw new Error(`could not run security to store ${service}`);
  }
  if (r.code !== 0) {
    const said = (r.stderr.trim() !== "" ? r.stderr : r.stdout).split(value).join("<redacted>").trim().slice(-300);
    throw new Error(`security exited ${r.code} storing ${service}${said === "" ? "" : `: ${said}`}`);
  }
}
