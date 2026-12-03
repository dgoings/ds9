// The tailnet, closed to a laptop sandbox's ordinary traffic. Docker's proxy runs on the laptop, so a connection through
// it reaches the tailnet as the laptop: every device, on every port, past the tag:sbx rules. A sandbox on the tailnet
// goes there through its own node instead, which the policy governs (kits/tailnet; docs/spikes.md, 2026-12-03).
import { check, type Runner } from "../proc.ts";

// Every tailnet name, and Tailscale's IPv4 and IPv6 ranges. The ranges also catch a name that resolves into them, a
// MagicDNS short name, a decimal or hex address, and a connection that skips the proxy: sbx checks the resolved address
// too. An IPv4-mapped IPv6 address is caught by the IPv4 range: sbx unmaps it, and folds ::ffff:100.64.0.0/106 into
// 100.64.0.0/10 as "already covered".
export const TAILNET = ["**.ts.net", "100.64.0.0/10", "fd7a:115c:a1e0::/48"];

// The subnets other devices route into the tailnet, from the laptop's own tailscale. Docker's proxy reaches them as the
// laptop when it accepts routes. A default route is an exit node's, which is the internet, and is left out. None when
// tailscale can't be read (not installed, or not on the PATH): only the ranges are denied then.
export async function tailnetRoutes(runner: Runner): Promise<string[]> {
  let stdout: string;
  try {
    const r = await runner(["tailscale", "status", "--json"], { timeoutMs: 15_000 });
    if (r.code !== 0) return [];
    stdout = r.stdout;
  } catch { return []; }
  let peers: unknown[];
  try { peers = Object.values((JSON.parse(stdout) as { Peer?: Record<string, unknown> }).Peer ?? {}); } catch { return []; }
  const routes = peers.flatMap(p => {
    const r = typeof p === "object" && p !== null ? (p as { PrimaryRoutes?: unknown }).PrimaryRoutes : undefined;
    return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : [];
  });
  return [...new Set(routes)].filter(r => !r.endsWith("/0"));
}

// A deny on the sandbox's own rules, which beats any allow, "**" too. sbx takes one already there as "already covered".
export async function denyTailnet(runner: Runner, step: string, name: string, entries: string[]): Promise<void> {
  await check(runner, step, ["sbx", "policy", "deny", "network", "--sandbox", name, entries.join(",")]);
}

// The entries a sandbox's own deny rows lack.
export function lacking(rows: { applies_to?: string; decision?: string; resources?: string[] }[], name: string, entries: string[]): string[] {
  const have = new Set(rows.filter(x => x.applies_to === `sandbox:${name}` && x.decision === "deny").flatMap(x => x.resources ?? []));
  return entries.filter(e => !have.has(e));
}
