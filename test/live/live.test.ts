// The live suite: real sandboxes, real services. It runs only when DS9_LIVE=1 (npm run test:live).
// Every sandbox is named ds9-live-<4 random> and is removed in a finally.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { dockerCredentials } from "../../src/cli/credentials.ts";
import { createDs9, type CreateOptions, type Ds9 } from "../../src/index.ts";
import { createCloud } from "../../src/cloud/index.ts";
import { spawnRunner } from "../../src/proc.ts";
import type { Box } from "../../src/box.ts";

const live = process.env.DS9_LIVE === "1";
const MINUTE = 60_000;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const liveName = (): string => "ds9-live-" + Array.from({ length: 4 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join("");
const sh = promisify(execFile);

// The same lookup the CLI makes: the two environment variables, then the keychain items.
const credentials = live ? await dockerCredentials(process.env, spawnRunner) : undefined;
const NO_CREDENTIALS = "no Docker credentials: set DS9_DOCKER_USERNAME and DS9_DOCKER_TOKEN, or the ds9-docker-username and ds9-docker-pat keychain items";
const cloudTest = (name: string, run: () => Promise<void>, timeout = 15 * MINUTE) =>
  test(name, { skip: !live ? "set DS9_LIVE=1" : credentials === undefined ? NO_CREDENTIALS : false, timeout }, run);
const localTest = (name: string, run: () => Promise<void>, timeout = 15 * MINUTE) =>
  test(name, { skip: live ? false : "set DS9_LIVE=1", timeout }, run);

const full = (): Ds9 => createDs9(credentials === undefined ? {} : { docker: credentials });
const cloudOnly = (): Ds9 => createCloud({ docker: credentials! });

// Make a sandbox named ds9-live-xxxx, hand it to the test, and remove it afterwards, whatever happened.
async function withBox(ds9: Ds9, options: CreateOptions, body: (box: Box) => Promise<void>): Promise<void> {
  const name = liveName();
  let made: Box | undefined;
  try {
    made = await ds9.create({ ...options, name });
    await body(made);
  } finally {
    if (made !== undefined) await made.remove({ force: true }).catch(e => console.error(`could not remove ${name}: ${(e as Error).message}`));
  }
}

// The HTTP status curl gets for a URL, or "000" when it couldn't connect. Output is only the code.
async function status(box: Box, url: string): Promise<string> {
  const r = await box.exec(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "30", url]);
  return r.stdout.trim();
}
async function out(box: Box, argv: string[], env?: Record<string, string>): Promise<string> {
  const r = await box.exec(argv, env === undefined ? {} : { env });
  assert.equal(r.exitCode, 0, `${argv.join(" ")} exited ${r.exitCode}: ${r.stderr.slice(-300)}`);
  return r.stdout;
}
// What list() says the sandbox's network is, found by name in the cloud listing.
async function listedNetwork(ds9: Ds9, name: string): Promise<string | undefined> {
  return (await ds9.list({ where: "cloud" })).boxes.find(b => b.name === name)?.network;
}
const hosts = (entries: { host: string }[]): string[] => entries.map(e => e.host);
const reaches = (entries: { host: string }[], host: string): boolean => hosts(entries).some(h => h === host || h.startsWith(host + ":"));

async function helloFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ds9-live-folder-"));
  await writeFile(join(dir, "hello.txt"), "hello from the laptop\n");
  await sh("git", ["init", "-q"], { cwd: dir });
  await sh("git", ["add", "hello.txt"], { cwd: dir });
  await sh("git", ["-c", "user.name=live", "-c", "user.email=live@example.com", "commit", "-q", "-m", "hello"], { cwd: dir });
  return dir;
}

async function hasGitEmail(box: Box): Promise<void> {
  const email = (await out(box, ["git", "config", "--global", "user.email"])).trim();
  assert.notEqual(email, "", "the new sandbox has no Git user.email");
}

localTest("local: create open, run, reach any host, remove", async () => {
  const ds9 = full();
  const laptop = createServer((_req, res) => res.end("laptop"));
  await new Promise<void>(done => laptop.listen(0, "127.0.0.1", done));
  const port = (laptop.address() as { port: number }).port;
  try {
    await withBox(ds9, { where: "local" }, async box => {
      assert.equal(box.info.network, "open");
      await hasGitEmail(box);
      assert.equal((await out(box, ["echo", "hi"])).trim(), "hi");
      assert.equal((await out(box, ["sh", "-c", "printf %s \"$DS9_T\""], { DS9_T: "v" })), "v");
      assert.equal(await status(box, "https://example.org"), "200");
      assert.ok(reaches(await box.network.reached(), "example.org"), "example.org is not in the reached list");

      const listed = (await ds9.list({ where: "local" })).boxes.find(b => b.name === box.info.name);
      assert.equal(listed?.network, "open");

      await box.stop();
      await box.resume();
      assert.equal(await status(box, "https://example.org"), "200", "example.org after stop and resume");

      // The sandbox's own localhost works although the deny rule names localhost.
      await out(box, ["sh", "-c", "nohup python3 -m http.server 8000 >/dev/null 2>&1 &"]);
      let own = "000";
      for (let i = 0; i < 20 && own !== "200"; i++) {
        own = await status(box, "http://localhost:8000");
        if (own !== "200") await new Promise(r => setTimeout(r, 500));
      }
      assert.equal(own, "200", "a server in the sandbox didn't answer on the sandbox's own localhost");

      // The laptop's service is refused.
      assert.equal(await status(box, `http://host.docker.internal:${port}`), "403", "the laptop's listener should be refused");
    });
  } finally {
    laptop.close();
  }
});

localTest("local: a restricted sandbox refuses, reports, and allows", async () => {
  const ds9 = full();
  await withBox(ds9, { where: "local", network: "restricted", allow: ["example.com", "example.net"] }, async box => {
    assert.equal(await status(box, "https://example.com"), "200");
    assert.equal(await status(box, "https://example.net"), "200");
    assert.equal(await status(box, "https://example.org"), "403");
    const listed = (await ds9.list({ where: "local" })).boxes.find(b => b.name === box.info.name);
    assert.equal(listed?.network, "restricted");
    assert.ok(reaches(await box.network.blocked(), "example.org"), "example.org is not in the blocked list");
    await box.network.allow(["example.org", "www.iana.org"]);
    assert.equal(await status(box, "https://example.org"), "200");
    assert.equal(await status(box, "https://www.iana.org"), "200");
  });
});

localTest("local: run uploads a folder and returns the command's output", async () => {
  const ds9 = full();
  const dir = await helloFolder();
  try {
    const outcome = await ds9.run({ where: "local", name: liveName(), upload: dir, command: ["cat", "hello.txt"] });
    assert.equal(outcome.exitCode, 0, outcome.stderr);
    assert.equal(outcome.stdout, "hello from the laptop\n");
    assert.equal(outcome.kept, false);
    const left = (await ds9.list({ where: "local" })).boxes.filter(b => b.name === outcome.box);
    assert.deepEqual(left, [], "run left its sandbox behind");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

cloudTest("cloud: create, run, list, renew, remove", async () => {
  const ds9 = full();
  const name = liveName();
  const box = await ds9.create({ where: "cloud", ttl: "1h", name });
  try {
    assert.equal(box.info.network, "open");
    await hasGitEmail(box);
    assert.equal(await status(box, "https://example.org"), "200");
    assert.equal((await out(box, ["uname", "-m"])).trim(), "aarch64");

    const MB2 = 2 * 1024 * 1024;
    const big = await box.exec(["sh", "-c", `head -c ${MB2} /dev/zero | tr '\\0' a`]);
    assert.equal(big.stdout.length, MB2, "2 MB of output didn't come back whole");
    assert.equal(big.truncated, undefined);

    const data = new Uint8Array(MB2).map((_, i) => (i * 31 + 7) % 256);
    await box.files.write("/tmp/two-mb.bin", data);
    const back = await box.files.read("/tmp/two-mb.bin");
    assert.equal(back.length, MB2);
    assert.ok(Buffer.from(back).equals(Buffer.from(data)), "the 2 MB file changed on the way back");

    const found = (await ds9.list({ where: "cloud" })).boxes.find(b => b.name === name);
    assert.ok(found, "list() doesn't show the sandbox");
    assert.ok(found.expiresAt !== undefined && found.expiresAt !== "", "the listing has no expiresAt");
    await box.renew("1h");
  } finally {
    await box.remove({ force: true }).catch(e => console.error(`could not remove ${name}: ${(e as Error).message}`));
  }
  assert.equal((await ds9.list({ where: "cloud" })).boxes.some(b => b.name === name), false, "the sandbox is still listed after remove");
});

cloudTest("cloud: a restricted sandbox reaches only its hosts", async () => {
  const ds9 = full();
  await withBox(ds9, { where: "cloud", ttl: "1h", network: "restricted", allow: ["example.com"] }, async box => {
    assert.equal(await status(box, "https://example.com"), "200");
    assert.match(await status(box, "https://example.org"), /^(000|403)$/, "example.org should be refused");
    assert.equal(await listedNetwork(ds9, box.info.name), "restricted", "list() doesn't show the sandbox as restricted");
  });
});

cloudTest("cloud: allow a host on a restricted sandbox while it runs", async () => {
  const ds9 = full();
  await withBox(ds9, { where: "cloud", ttl: "1h", network: "restricted", allow: ["example.com"] }, async box => {
    assert.match(await status(box, "https://example.org"), /^(000|403)$/, "example.org should be refused before the allow");
    await box.network.allow(["example.org"]);
    assert.equal(await status(box, "https://example.org"), "200");
    assert.equal(await status(box, "https://example.com"), "200", "example.com stopped working after the allow");
    // sbx took over this sandbox's rules with the allow, so the API refuses to say what they are (HTTP 409, failedPrecondition)
    // and list() leaves the network blank. What matters is that a restricted sandbox is never listed as open.
    const listed = await listedNetwork(ds9, box.info.name);
    assert.ok(listed !== "open", "list() shows a restricted sandbox as open after the allow");
  });
});

cloudTest("cloud: allow with the laptop off restarts the sandbox", async () => {
  const ds9 = cloudOnly();
  await withBox(ds9, { where: "cloud", ttl: "1h", network: "restricted", allow: ["example.com"] }, async box => {
    await assert.rejects(box.network.allow(["example.org"]), /restart/i);
    await box.network.allow(["example.org"], { restart: true });
    assert.equal(await status(box, "https://example.org"), "200");
    assert.equal(await status(box, "https://example.com"), "200");
    assert.equal(await listedNetwork(ds9, box.info.name), "restricted", "list() shows the sandbox as open after the restart");
  });
});

cloudTest("cloud: run uploads a folder, and a restricted clone works", async () => {
  const ds9 = full();
  const dir = await helloFolder();
  try {
    const outcome = await ds9.run({ where: "cloud", ttl: "1h", name: liveName(), upload: dir, command: ["cat", "hello.txt"] });
    assert.equal(outcome.exitCode, 0, outcome.stderr);
    assert.equal(outcome.stdout, "hello from the laptop\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await withBox(ds9, { where: "cloud", ttl: "1h", network: "restricted", repo: "octocat/Hello-World" }, async box => {
    const listing = await out(box, ["ls"]);
    assert.match(listing, /README/, "the checkout has no README");
  });
});
