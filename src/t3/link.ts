import type { Box } from "../box.ts";
import { Ds9Error } from "../errors.ts";
import type { Runner } from "../proc.ts";
import type { T3, T3Environment } from "./t3.ts";

export const T3_PORT = 3773;
export const NO_T3_CLI = (path: string): string => `no T3 CLI at ${path}. Install T3 Code, or set DS9_T3_CLI.`;

const NAME = /^[a-z0-9][a-z0-9-]{1,38}$/;
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
const TOKEN = /^Token:\s*(\S+)/m;
const LINK_LABEL = "hub-link";
const MINT_LIMIT_MS = 60_000;

const fail = (message: string, command?: string): Ds9Error =>
  new Ds9Error("t3", message, command === undefined ? {} : { command });

export function checkName(name: string): void {
  if (!NAME.test(name)) throw fail(`"${name}" is not a valid sandbox name: lowercase letters, digits and "-", 2 to 39 characters, starting with a letter or digit`);
}

export function checkDevice(label: string): void {
  if (!DEVICE.test(label)) throw fail(`"${label.replace(/[^\x20-\x7e]/g, "?")}" is not a valid device name: letters, digits, space, ".", "_" and "-", 1 to 40 characters, starting with a letter or digit`);
}

export async function workerUrl(runner: Runner, name: string): Promise<string> {
  const argv = ["tailscale", "status", "--json"];
  const r = await runner(argv);
  let status: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(r.stdout);
    if (typeof parsed === "object" && parsed !== null) status = parsed as Record<string, unknown>;
  } catch { /* handled below */ }
  if (r.code !== 0 || status === undefined) throw fail("could not read tailscale status on this laptop", argv.join(" "));
  const self = status["Self"];
  if (typeof self !== "object" || self === null) {
    throw fail(`tailscale has no node on this laptop (state ${String(status["BackendState"])})`);
  }
  const magic = status["MagicDNSSuffix"];
  if (typeof magic === "string" && magic !== "") return `https://${name}.${magic}`;
  const dns = (self as Record<string, unknown>)["DNSName"];
  const suffix = typeof dns === "string" ? dns.replace(/\.$/, "").split(".").slice(1).join(".") : "";
  if (suffix === "") throw fail("tailscale on this laptop has no tailnet name");
  return `https://${name}.${suffix}`;
}

function normal(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch { return url.replace(/\/+$/, ""); }
}

export function environmentsAt(all: T3Environment[], url: string): T3Environment[] {
  const wanted = normal(url);
  return all.filter(e => e.urls.some(u => normal(u) === wanted));
}

export async function hasT3(box: Box): Promise<boolean> {
  return (await box.exec(["sh", "-c", "command -v t3"])).exitCode === 0;
}

// The command's output holds the code in text and in a QR, so none of it goes in an error.
export async function mintToken(box: Box, label: string): Promise<string> {
  const name = box.info.name;
  const argv = ["t3", "pair", "--label", label, "--ttl", "10m"];
  let found: RegExpExecArray | null = null;
  try {
    const r = await box.exec(argv, { timeoutMs: MINT_LIMIT_MS });
    if (r.exitCode === 0) found = TOKEN.exec(`${r.stdout}\n${r.stderr}`);
  } catch { /* the same message: the cause could quote the output */ }
  if (found === null || found[1] === undefined) throw fail(`could not mint a pairing code in ${name}. Is T3 running there?`);
  return found[1];
}

async function ready(box: Box): Promise<void> {
  const { name, status, where } = box.info;
  if (status !== "running") throw fail(`${name} is ${status}. Start it first: ds9 start ${name} ${where === "cloud" ? "--cloud" : "--local"}`);
  if (!(await hasT3(box))) throw fail(`${name} has no T3 server. Make one with ds9 create --t3`);
}

const time = (e: T3Environment): number => {
  const t = e.expiresAt === undefined ? NaN : Date.parse(e.expiresAt);
  return Number.isNaN(t) ? -Infinity : t;
};

// Links again even where a link exists: that is how one is renewed.
export async function link(deps: { t3: T3; runner: Runner }, box: Box): Promise<{ name: string; url: string; environmentId: string }> {
  const name = box.info.name;
  await ready(box);
  const url = await workerUrl(deps.runner, name);
  const code = await mintToken(box, LINK_LABEL);
  await deps.t3.link(url, code);
  const at = environmentsAt(await deps.t3.environments(), url);
  let best: T3Environment | undefined;
  for (const e of at) if (best === undefined || time(e) > time(best)) best = e;
  if (best === undefined) throw fail(`linked ${url}, but it is not in t3 environment list`);
  return { name, url, environmentId: best.environmentId };
}

// The token is only in the result: the URL and the app link.
export async function pair(deps: { runner: Runner }, box: Box, device: string): Promise<{ url: string; appLink: string }> {
  checkDevice(device);
  await ready(box);
  const base = await workerUrl(deps.runner, box.info.name);
  const token = await mintToken(box, device);
  const url = `${base}/pair#token=${token}`;
  return { url, appLink: "t3code://pair?pairingUrl=" + encodeURIComponent(url) };
}
