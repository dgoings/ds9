import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the base kit allows GitHub and names no T3", () => {
  const yaml = read("kits/ts/base/base.yaml");
  for (const host of ["github.com:443", "api.github.com:443", "downloads.claude.ai:443"]) assert.ok(yaml.includes(`- ${host}`), host);
  assert.ok(yaml.includes("com.docker.sandbox/git-identity@1"));
  assert.ok(yaml.includes("gh pr create"));
  assert.ok(yaml.includes("Never push to the default branch."));
  assert.equal(/dockerfile:/.test(yaml), false);
  for (const file of readdirSync(new URL("../kits/ts/base", import.meta.url), { recursive: true, encoding: "utf8" })) {
    const path = `kits/ts/base/${file}`;
    if (statSync(new URL(`../${path}`, import.meta.url)).isFile()) assert.equal(/t3/i.test(read(path)), false, path);
  }
});

test("the T3 kit pins its version and its port", () => {
  const yaml = read("kits/ts/t3/t3.yaml");
  assert.match(yaml, /t3Version:\s*\n\s*default: "0\.1\.13"/);
  assert.match(yaml, /t3Telemetry:\s*\n\s*default: "false"/);
  assert.match(yaml, /servePort:\s*\n\s*default: "3773"/);
  assert.ok(yaml.includes("T3_VERSION"));
  assert.ok(yaml.includes("T3CODE_TELEMETRY_ENABLED"));
  assert.ok(yaml.includes("DS9_T3_PORT"));
  assert.ok(yaml.includes('"t3@${{ kit.args.t3Version }}"'));
  assert.ok(yaml.includes("release-assets.githubusercontent.com:443"));
  assert.ok(yaml.includes("objects.githubusercontent.com:443"));
  assert.ok(yaml.includes("dockerfile: t3.dockerfile"));
  assert.equal(yaml.includes("downloads.claude.ai"), false);
});

test("the T3 kit starts one command as the agent user", () => {
  const yaml = read("kits/ts/t3/t3.yaml");
  assert.equal(yaml.match(/- command:/g)?.length, 1);
  assert.match(yaml, /- command: \/usr\/local\/bin\/ds9-t3-serve\n\s+user: agent\n\s+background: true/);
});

test("the T3 kit seeds the settings file without overwriting", () => {
  const yaml = read("kits/ts/t3/t3.yaml");
  assert.match(yaml, /path: \/home\/agent\/\.t3\/userdata\/settings\.json/);
  assert.ok(yaml.includes('"linkedEnvironmentsEnabled": true'));
  assert.ok(yaml.includes('"guestSharingEnabled": true'));
  assert.ok(yaml.includes('mode: "0644"'));
  assert.ok(yaml.includes("overwrite: false"));
});

test("the T3 kit builds the release archive and copies its scripts", () => {
  const dockerfile = read("kits/ts/t3/t3.dockerfile");
  for (const part of ["SHA256SUMS", "/opt/t3", "/usr/local/bin/t3", "ubuntu:26.04", "libatomic1", "COPY --chmod=0755 scripts/ /usr/local/bin/"]) assert.ok(dockerfile.includes(part), part);
});

test("ds9-t3-serve is executable and does not publish by itself", () => {
  const url = new URL("../kits/ts/t3/scripts/ds9-t3-serve", import.meta.url);
  assert.ok((statSync(url).mode & 0o111) !== 0, "executable");
  const text = read("kits/ts/t3/scripts/ds9-t3-serve");
  assert.equal(text.includes("--tailscale-serve"), false);
  assert.ok(text.includes("--host 127.0.0.1"));
  assert.ok(text.includes("--no-browser"));
});

test("the tailnet kit still names no T3", () => {
  const yaml = read("kits/ts/tailnet/tailnet.yaml");
  for (const part of ["tailscale.com", "*.tailscale.com", "acme-v02.api.letsencrypt.org", "ds9-tailscaled", "/var/lib/tailscale", "long-running@1", "TAILSCALE_VERSION", "ds9-tailscale-login", "# Tailnet"]) assert.ok(yaml.includes(part), part);
  for (const file of ["tailnet.yaml", "tailnet.dockerfile", "scripts/ds9-tailscaled", "scripts/ds9-tailscale-login"]) assert.equal(/t3/i.test(read(`kits/ts/tailnet/${file}`)), false, file);
});
