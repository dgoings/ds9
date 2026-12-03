import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the kit keeps tailscale and its three hosts, and has nothing of T3 in it", () => {
  const yaml = read("kits/tailnet/tailnet.yaml");
  for (const part of ["tailscale.com", "*.tailscale.com", "acme-v02.api.letsencrypt.org", "ds9-tailscaled", "/var/lib/tailscale", "long-running@1", "TAILSCALE_VERSION", "ds9-tailscale-login", "# Tailnet"]) assert.ok(yaml.includes(part), part);
  for (const file of ["tailnet.yaml", "tailnet.dockerfile", "scripts/ds9-tailscaled", "scripts/ds9-tailscale-login"]) assert.equal(/t3/i.test(read(`kits/tailnet/${file}`)), false, file);
  for (const script of ["scripts/ds9-tailscaled", "scripts/ds9-tailscale-login"]) assert.ok((statSync(new URL(`../kits/tailnet/${script}`, import.meta.url)).mode & 0o111) !== 0, `${script} is executable`);
});

test("tailscaled offers the sandbox's own node as an HTTP and SOCKS5 proxy on loopback only, and the agent is told how to use it", () => {
  const script = read("kits/tailnet/scripts/ds9-tailscaled");
  assert.ok(script.includes("--outbound-http-proxy-listen=127.0.0.1:1055"), "http proxy");
  assert.ok(script.includes("--socks5-server=127.0.0.1:1055"), "socks5 proxy");
  assert.ok(read("kits/tailnet/tailnet.yaml").includes("--proxy http://127.0.0.1:1055"), "agent context");
});
