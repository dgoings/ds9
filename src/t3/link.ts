import type { Box } from "../box.ts";
import { Ds9Error } from "../errors.ts";
import { agentOf } from "../agents.ts";
import type { Runner } from "../proc.ts";
import { savedRoutes, serve, type Scheme } from "../tailnet/layer.ts";
import { timed } from "../timing.ts";
import type { T3, T3Environment } from "./t3.ts";

export const T3_PORT = 3773;
// The laptop links to T3 over plain HTTP on the tailnet: WireGuard already encrypts it, and there is no certificate to wait for.
export const T3_ROUTE = { scheme: "http", listen: 80 } as const;
// `ds9 pair --https` and guest sharing use HTTPS on 443, served the first time it is asked for.
export const PAIR_ROUTE = { scheme: "https", listen: 443 } as const;
// How the laptop asks a URL until it answers 200: the curl limit in seconds and the sleep between tries.
export interface Probe { runner: Runner; sleep?: (ms: number) => Promise<void>; now?: () => Date }
export const SHORT_PROBE = { limitS: 2, everyMs: 500 } as const;
export const CERT_PROBE = { limitS: 5, everyMs: 3_000 } as const;
const PROBE_FOR_MS = 180_000;
export const NO_T3_CLI = (path: string): string => `no T3 CLI at ${path}. Install T3 Code, or set DS9_T3_CLI.`;

const NAME = /^[a-z0-9][a-z0-9-]{1,38}$/;
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
const TOKEN = /^Token:\s*(\S+)/m;
export const LINK_LABEL = "hub-link";
const MINT_LIMIT_MS = 60_000;

const fail = (message: string, command?: string): Ds9Error =>
  new Ds9Error("t3", message, command === undefined ? {} : { command });
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
// A message as the start of a longer one: it ends with a stop.
const sentence = (text: string): string => (/[.?!]$/.test(text) ? text : `${text}.`);

export function checkName(name: string): void {
  if (!NAME.test(name)) throw fail(`"${name}" is not a valid sandbox name: lowercase letters, digits and "-", 2 to 39 characters, starting with a letter or digit`);
}

export function checkDevice(label: string): void {
  if (!DEVICE.test(label)) throw fail(`"${label.replace(/[^\x20-\x7e]/g, "?")}" is not a valid device name: letters, digits, space, ".", "_" and "-", 1 to 40 characters, starting with a letter or digit`);
}

// The sandbox's URL on the tailnet, always by its MagicDNS name and never its 100.x address: off the tailnet an address
// in that shared range could reach someone else in clear. Plain http unless https is asked for.
export async function workerUrl(runner: Runner, name: string, scheme: Scheme = "http"): Promise<string> {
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
  if (typeof magic === "string" && magic !== "") return `${scheme}://${name}.${magic}`;
  const dns = (self as Record<string, unknown>)["DNSName"];
  const suffix = typeof dns === "string" ? dns.replace(/\.$/, "").split(".").slice(1).join(".") : "";
  if (suffix === "") throw fail("tailscale on this laptop has no tailnet name");
  return `${scheme}://${name}.${suffix}`;
}

// A host name without its case or a trailing dot.
const bare = (host: string): string => host.replace(/\.$/, "").toLowerCase();

// The host of a URL DS9 links to: http or https, on the scheme's own port or T3's. Undefined for any other URL.
function linkHost(url: string): string | undefined {
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  if (u.port !== "" && u.port !== String(T3_PORT)) return undefined;
  return bare(u.hostname);
}

// The scheme, host and port of a URL, so two spellings of one address compare equal. Undefined for a URL that isn't one.
function address(url: string): string | undefined {
  try {
    const u = new URL(url);
    return `${u.protocol}//${bare(u.hostname)}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
  } catch { return undefined; }
}

// Whether a linked URL is at the same sandbox as `url`, by either scheme.
export function sameHost(linked: string, url: string): boolean {
  const wanted = linkHost(url);
  return wanted !== undefined && linkHost(linked) === wanted;
}

// The environments linked to the URL's host, by either scheme. So a link made before http, or on T3's own port, is found.
export function environmentsAt(all: T3Environment[], url: string): T3Environment[] {
  return all.filter(e => e.urls.some(u => sameHost(u, url)));
}

const IPV4 = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const IPV6 = /^[0-9a-f:]+$/i;

// The sandbox's address on the tailnet, from its own `tailscale status`: IPv4 when it has one, else IPv6 in brackets as
// curl's --resolve takes it. Undefined when it can't be read. Only for the laptop's probe: a URL keeps the name.
export async function nodeAddress(box: Box): Promise<string | undefined> {
  try {
    const r = await box.exec(["tailscale", "status", "--json"]);
    if (r.exitCode !== 0) return undefined;
    const self: unknown = (JSON.parse(r.stdout) as Record<string, unknown> | null)?.["Self"];
    const ips: unknown = typeof self === "object" && self !== null ? (self as Record<string, unknown>)["TailscaleIPs"] : undefined;
    const all = Array.isArray(ips) ? ips.filter((ip): ip is string => typeof ip === "string") : [];
    const v4 = all.find(ip => IPV4.test(ip));
    if (v4 !== undefined) return v4;
    const v6 = all.find(ip => ip.includes(":") && IPV6.test(ip));
    return v6 === undefined ? undefined : `[${v6}]`;
  } catch { return undefined; }
}

// Asks the URL from the laptop until it answers 200, for up to 180 seconds. The time curl takes counts. With `at`, the
// sandbox's address, the URL's name is resolved to it: the laptop then never looks the name up before MagicDNS has it,
// which can break its name lookups for about a minute. The URL asked is still the name's.
export async function answering(deps: Probe, url: string, timing: { limitS: number; everyMs: number } = SHORT_PROBE, at?: string): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const now = deps.now ?? (() => new Date());
  const resolve = at === undefined ? [] : ["--resolve", `${resolvedName(url)}:${at}`];
  const argv = ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", String(timing.limitS), ...resolve, `${url}/`];
  const end = now().getTime() + PROBE_FOR_MS;
  for (;;) {
    let code = "";
    try { code = (await deps.runner(argv)).stdout.trim(); } catch { code = ""; }
    if (code === "200") return;
    if (now().getTime() >= end) throw fail(`timed out after ${PROBE_FOR_MS / 1000}s waiting for T3 at ${url}`, argv.join(" "));
    await sleep(timing.everyMs);
  }
}

// "<host>:<port>" of a URL, the port the scheme's own when it has none.
function resolvedName(url: string): string {
  const u = new URL(url);
  return `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
}

// Serves T3's port on the route unless that route is saved already. True when it served.
export async function servedT3(box: Box, on: { scheme: Scheme; listen: number }): Promise<boolean> {
  const saved = await savedRoutes(box);
  if (saved.some(r => r.scheme === on.scheme && r.listen === on.listen && r.port === T3_PORT)) return false;
  await serve(box, T3_PORT, on);
  return true;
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
  if (!(await hasT3(box))) throw fail(`${name} has no T3 server. Make one with ds9 create --agent ${agentOf(box.info) ?? "<agent>"} --t3`);
}

const time = (e: T3Environment): number => {
  const t = e.expiresAt === undefined ? NaN : Date.parse(e.expiresAt);
  return Number.isNaN(t) ? -Infinity : t;
};

// What a create has for the link. It has just checked T3, served its route and had the URL answer, so the link
// checks none of it again. The code was minted and the laptop's environments listed beside serve and the probe.
// stopped: true once the create was interrupted. It is checked right before the link call, so an old link unlinked
// while the interrupt came is linked back and no new link is made to a sandbox being removed.
export interface Prepared { url: string; code: Promise<string>; listed: Promise<T3Environment[]>; stopped?: () => boolean }

// The id of the link at the URL, the newest when there are several.
function linkedAt(all: T3Environment[], url: string): string | undefined {
  let best: T3Environment | undefined;
  for (const e of environmentsAt(all, url)) if (best === undefined || time(e) > time(best)) best = e;
  return best?.environmentId;
}

// Links again even where a link exists: that is how one is renewed. A sandbox linked before http gets the http route
// first. T3 refuses a second link to one server at another address, so a link of the sandbox at another address (https,
// or T3's own port) is unlinked first, but only once the http URL answers. `replaced` lists those old addresses. If
// the http link then fails, the first old address is linked back, so a failure never leaves the sandbox unlinked
// without saying so. The environment id is read from the link's output, and listed only when it can't be.
export async function link(deps: { t3: T3 } & Probe, box: Box, made?: Prepared): Promise<{ name: string; url: string; environmentId: string; replaced?: string[] }> {
  const name = box.info.name;
  let url: string;
  let listed: Promise<T3Environment[]>;
  if (made === undefined) {
    await timed("link ready", () => ready(box));
    url = await timed("link laptop url", () => workerUrl(deps.runner, name));
    const served = await timed("link routes", () => servedT3(box, T3_ROUTE));
    listed = timed("link list", () => deps.t3.environments());
    const here = address(url);
    if (served || environmentsAt(await listed, url).some(e => !e.urls.some(u => address(u) === here))) await answering(deps, url);
  } else {
    ({ url, listed } = made);
  }
  const here = address(url);
  const old = environmentsAt(await listed, url).filter(e => !e.urls.some(u => address(u) === here));
  const replaced: string[] = [];
  try {
    for (const e of old) {
      const was = e.urls.find(u => sameHost(u, url)) ?? e.urls[0] ?? "";
      try { await deps.t3.unlink(e.environmentId); } catch (why) {
        // Another link may have unlinked it first: only a link still at that address is a failure.
        const at = address(was);
        const still = await deps.t3.environments().then(all => all.some(x => x.urls.some(u => address(u) === at)), () => true);
        if (still) {
          throw fail(`couldn't unlink the old link of ${name} at ${was} (${reason(why)}), so it can't be linked over http. Unlink it: ${deps.t3.cli} environment unlink ${e.environmentId}`);
        }
      }
      replaced.push(was);
    }
    const code = await (made?.code ?? timed("link mint code", () => mintToken(box, LINK_LABEL)));
    if (made?.stopped?.() === true) throw fail(`the T3 link of ${name} was stopped`);
    const printed = await timed("link call", () => deps.t3.link(url, code));
    const environmentId = printed ?? await timed("link list after", async () => {
      const id = linkedAt(await deps.t3.environments(), url);
      if (id === undefined) throw fail(`linked ${url}, but it is not in t3 environment list`);
      return id;
    });
    return { name, url, environmentId, ...(replaced.length > 0 ? { replaced } : {}) };
  } catch (e) {
    const was = replaced[0];
    if (was === undefined) throw e;
    const why = sentence(reason(e));
    try { await deps.t3.link(was, await mintToken(box, LINK_LABEL)); } catch (again) {
      throw fail(`${why} The old link at ${was} was unlinked first, and linking it back failed too (${reason(again)}), so ${name} has no T3 link. Link it: ds9 link ${name}`);
    }
    throw fail(`${why} The old link at ${was} was unlinked first, and was linked back`);
  }
}

// The token is only in the result: the URL and the app link. Pairing is over plain http on 80 by default, the route the
// laptop's link uses, so there is no certificate to wait for; the Android T3 app pairs over it. iOS is unchecked there
// (App Transport Security), so https asks for HTTPS on 443, served the first time it is asked for; that first pair
// waits for the certificate.
export async function pair(deps: Probe, box: Box, device: string, scheme: Scheme = "http"): Promise<{ url: string; appLink: string }> {
  checkDevice(device);
  // From plain JavaScript a caller can pass anything: refuse it here, not after a 180 s probe of a bad URL.
  if (scheme !== "http" && scheme !== "https") throw fail(`the scheme is http or https, not ${String(scheme)}`);
  await ready(box);
  if (scheme === "https") {
    // 443 may serve a port of the user's (ds9 serve). Pairing doesn't take it back without being told to.
    const held = (await savedRoutes(box)).find(r => r.listen === PAIR_ROUTE.listen && r.port !== T3_PORT);
    if (held !== undefined) {
      const n = box.info.name;
      throw fail(`443 on ${n} serves port ${held.port} (ds9 serve), and ds9 pair --https needs it for T3. Give it back to T3, which stops serving port ${held.port}: ds9 serve ${n} ${T3_PORT}`);
    }
  }
  // Every --t3 sandbox has its route on 80 already; one linked before http gets it here, as ds9 link gives it.
  await servedT3(box, scheme === "https" ? PAIR_ROUTE : T3_ROUTE);
  const [base, at] = await Promise.all([workerUrl(deps.runner, box.info.name, scheme), nodeAddress(box)]);
  await answering(deps, base, scheme === "https" ? CERT_PROBE : SHORT_PROBE, at);
  const token = await mintToken(box, device);
  const url = `${base}/pair#token=${token}`;
  return { url, appLink: "t3code://pair?pairingUrl=" + encodeURIComponent(url) };
}
