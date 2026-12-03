// The tailnet, closed to a laptop sandbox's ordinary traffic. Docker's proxy runs on the laptop, so a connection through
// it reaches the tailnet as the laptop: every device, on every port, past the tag:sbx rules. A sandbox on the tailnet
// goes there through its own node instead, which the policy governs (kits/tailnet; docs/spikes.md, 2026-12-03).
import { check, type Runner } from "../proc.ts";

// Every tailnet name, and Tailscale's IPv4 and IPv6 ranges. The ranges also catch a name that resolves into them, a
// MagicDNS short name, and a connection that skips the proxy: sbx checks the resolved address too.
export const TAILNET = ["**.ts.net", "100.64.0.0/10", "fd7a:115c:a1e0::/48"];

// A deny on the sandbox's own rules, which beats any allow, "**" too.
export async function denyTailnet(runner: Runner, step: string, name: string): Promise<void> {
  await check(runner, step, ["sbx", "policy", "deny", "network", "--sandbox", name, TAILNET.join(",")]);
}
