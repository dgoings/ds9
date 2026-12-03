import { test } from "node:test";
import assert from "node:assert/strict";
import { TailscaleApi } from "../src/tailnet/api.ts";
import { tailscaleCredentials } from "../src/tailnet/credentials.ts";
import { Ds9Error } from "../src/errors.ts";
import { FakeRunner } from "./fakes.ts";

const BASE = "https://api.tailscale.com";
const SECRET = "tskey-client-SECRET-0123";
const TOKEN = "tskey-api-TOKEN-4567";

interface Sent { method: string; url: string; headers: Record<string, string>; body: string | undefined }
type Reply = { status?: number; body?: unknown };

function setup(routes: Record<string, Reply | Reply[]>, clock = { now: 0 }) {
  const sent: Sent[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    sent.push({ method, url, headers: { ...(init.headers as Record<string, string>) }, body: init.body === undefined ? undefined : String(init.body) });
    const key = `${method} ${url.slice(BASE.length)}`;
    const entry = routes[key];
    if (entry === undefined) throw new Error(`unexpected ${key}`);
    const reply = Array.isArray(entry) ? entry.shift()! : entry;
    const body = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
    return new Response(reply.status === 204 || reply.status === 404 ? null : body, { status: reply.status ?? 200 });
  }) as typeof fetch;
  let credentialReads = 0;
  const api = new TailscaleApi(async () => { credentialReads++; return { id: "client-id", secret: SECRET }; }, fetchFn, () => clock.now);
  return { api, sent, clock, reads: () => credentialReads };
}

const tokenReply = (expires = 3600): Reply => ({ body: { access_token: TOKEN, token_type: "Bearer", expires_in: expires } });
const device = (id: string, hostname: string, extra: { name?: string; tags?: string[] } = {}) =>
  ({ id, hostname, name: extra.name ?? `${hostname}.tail1234.ts.net`, tags: extra.tags ?? ["tag:sbx"] });

test("the token request is form-encoded, and the token is kept until near its expiry", async () => {
  const { api, sent, clock, reads } = setup({
    "POST /api/v2/oauth/token": [tokenReply(), tokenReply()],
    "GET /api/v2/tailnet/-/devices": { body: { devices: [] } },
  });
  assert.equal(reads(), 0);
  await api.nodes("host");
  assert.equal(reads(), 1);
  assert.equal(sent[0]!.headers["Content-Type"], "application/x-www-form-urlencoded");
  const form = new URLSearchParams(sent[0]!.body);
  assert.deepEqual([...form.entries()], [["client_id", "client-id"], ["client_secret", SECRET]]);
  assert.equal(sent[1]!.headers.Authorization, `Bearer ${TOKEN}`);
  clock.now = (3600 - 61) * 1000;
  await api.nodes("host");
  assert.equal(sent.filter(s => s.url.endsWith("/oauth/token")).length, 1);
  clock.now = (3600 - 59) * 1000;
  await api.nodes("host");
  assert.equal(sent.filter(s => s.url.endsWith("/oauth/token")).length, 2);
  assert.equal(reads(), 1);
});

test("the key request has exactly the body Tailscale needs for a one-use tagged key", async () => {
  const { api, sent } = setup({ "POST /api/v2/oauth/token": tokenReply(), "POST /api/v2/tailnet/-/keys": { body: { id: "k1", key: "tskey-auth-abc" } } });
  assert.deepEqual(await api.mintKey(), { id: "k1", key: "tskey-auth-abc" });
  assert.equal(sent.at(-1)!.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(sent.at(-1)!.body!), { capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: ["tag:sbx"] } } }, expirySeconds: 600 });
});

test("an answer with no key is an error that does not repeat the body", async () => {
  const { api } = setup({ "POST /api/v2/oauth/token": tokenReply(), "POST /api/v2/tailnet/-/keys": { body: { id: "k1", note: "SOMETHING-UNIQUE" } } });
  await assert.rejects(api.mintKey(), (e: Ds9Error) => e instanceof Ds9Error && e.step === "tailnet" && !e.message.includes("SOMETHING-UNIQUE") && !e.message.includes("k1"));
});

test("a node is a tag:sbx device whose hostname is the host, whatever its name", async () => {
  const devices = [
    device("1", "ds9-a"), device("2", "ds9-a", { name: "ds9-a-1.tail1234.ts.net" }), device("3", "ds9-a-1"),
    device("4", "ds9-ab"), device("5", "ds9-a-b"), device("6", "ds9-a", { tags: [] }),
    device("7", "ds9-x", { name: "ds9-ab.tail1234.ts.net" }), device("8", "other"), device("9", "DS9-A", { name: "ds9-a-2.tail1234.ts.net." }),
  ];
  const { api } = setup({ "POST /api/v2/oauth/token": tokenReply(), "GET /api/v2/tailnet/-/devices": { body: { devices } } });
  const found = await api.nodes("ds9-a");
  assert.deepEqual(found.map(n => n.id), ["1", "2", "9"]);
  assert.deepEqual(found[1], { id: "2", hostname: "ds9-a", name: "ds9-a-1.tail1234.ts.net" });
  assert.deepEqual(found[2], { id: "9", hostname: "DS9-A", name: "ds9-a-2.tail1234.ts.net" });

  // The node of the sandbox ds9-a-1 is not ds9-a's, though its name has the shape of a clash.
  const sibling = setup({ "POST /api/v2/oauth/token": tokenReply(), "GET /api/v2/tailnet/-/devices": { body: { devices: [device("1", "ds9-a-1", { name: "ds9-a-1.tail1234.ts.net" })] } } });
  assert.deepEqual(await sibling.api.nodes("ds9-a"), []);

  const dots = setup({ "POST /api/v2/oauth/token": tokenReply(), "GET /api/v2/tailnet/-/devices": { body: { devices: [device("1", "a.b"), device("2", "axb")] } } });
  assert.deepEqual((await dots.api.nodes("a.b")).map(n => n.id), ["1"]);

  const untagged = setup({ "POST /api/v2/oauth/token": tokenReply(), "GET /api/v2/tailnet/-/devices": { body: { devices: [{ id: "1", hostname: "ds9-a", name: "ds9-a.t.ts.net" }] } } });
  assert.deepEqual(await untagged.api.nodes("ds9-a"), []);

  // A name alone does not make a node.
  const named = setup({ "POST /api/v2/oauth/token": tokenReply(), "GET /api/v2/tailnet/-/devices": { body: { devices: [device("1", "x", { name: "ds9-a.tail1234.ts.net." })] } } });
  assert.deepEqual(await named.api.nodes("ds9-a"), []);
});

test("free deletes every node of the host, and a 404 is success", async () => {
  const devices = [device("1", "ds9-a"), device("2", "ds9-a", { name: "ds9-a-1.tail1234.ts.net" }), device("3", "ds9-ab"), device("a/b", "ds9-a", { name: "ds9-a-2.tail1234.ts.net" }), device("4", "ds9-a-2")];
  const { api, sent } = setup({
    "POST /api/v2/oauth/token": tokenReply(),
    "GET /api/v2/tailnet/-/devices": { body: { devices } },
    "DELETE /api/v2/device/1": { status: 200 },
    "DELETE /api/v2/device/2": { status: 404 },
    "DELETE /api/v2/device/a%2Fb": { status: 204 },
  });
  assert.deepEqual(await api.free("ds9-a"), ["1", "2", "a/b"]);
  assert.deepEqual(sent.filter(s => s.method === "DELETE").map(s => s.url), [`${BASE}/api/v2/device/1`, `${BASE}/api/v2/device/2`, `${BASE}/api/v2/device/a%2Fb`]);
});

test("another status is an error with the method, the path and the status", async () => {
  const { api } = setup({ "POST /api/v2/oauth/token": tokenReply(), "GET /api/v2/tailnet/-/devices": { status: 403, body: "nope" } });
  await assert.rejects(api.nodes("h"), (e: Ds9Error) => e instanceof Ds9Error && e.step === "tailnet" && e.message === "GET /api/v2/tailnet/-/devices answered 403");
  const failedToken = setup({ "POST /api/v2/oauth/token": { status: 401, body: "bad" } });
  await assert.rejects(failedToken.api.mintKey(), (e: Ds9Error) => e.message === "POST /api/v2/oauth/token answered 401");
});

test("no key, secret or token is in any error", async () => {
  const echo = `tskey-auth-abc ${SECRET} ${TOKEN}`;
  const clean = (e: Error) => !/tskey-|SECRET-0123|TOKEN-4567/.test(e.message) && !echo.split(" ").some(s => e.message.includes(s));
  const a = setup({ "POST /api/v2/oauth/token": tokenReply(), "POST /api/v2/tailnet/-/keys": { status: 500, body: echo } });
  await assert.rejects(a.api.mintKey(), clean);
  const b = setup({ "POST /api/v2/oauth/token": { status: 401, body: echo } });
  await assert.rejects(b.api.mintKey(), clean);
  const c = setup({ "POST /api/v2/oauth/token": { body: "not json " + echo } });
  await assert.rejects(c.api.mintKey(), clean);
  // A network failure's own text is redacted too.
  const failing = new TailscaleApi(async () => ({ id: "i", secret: SECRET }), (async () => { throw new Error(`connect failed ${SECRET} tskey-auth-abc`); }) as typeof fetch);
  await assert.rejects(failing.mintKey(), (e: Ds9Error) => e instanceof Ds9Error && e.step === "tailnet" && clean(e) && e.message.includes("<redacted>") && e.message.startsWith("POST /api/v2/oauth/token failed: "));
  // A token that reaches an error is redacted once it is known.
  const d = setup({ "POST /api/v2/oauth/token": tokenReply(), "GET /api/v2/tailnet/-/devices": { status: 500, body: echo } });
  await assert.rejects(d.api.nodes("h"), (e: Ds9Error) => clean(e));
});

test("credentials come from the environment, then the keychain, then nothing; each keychain read has a limit", async () => {
  const none = new FakeRunner();
  assert.deepEqual(await tailscaleCredentials({ DS9_TAILSCALE_OAUTH_ID: "i", DS9_TAILSCALE_OAUTH_SECRET: "s" }, none.run, "darwin"), { id: "i", secret: "s" });
  assert.equal(none.calls.length, 0);

  const keychain = () => new FakeRunner([
    [["security", "find-generic-password", "-s", "ds9-tailscale-oauth-id", "-w"], { stdout: "kid\n" }],
    [["security", "find-generic-password", "-s", "ds9-tailscale-oauth-secret", "-w"], { stdout: "ksecret\n" }],
  ]);
  const k = keychain();
  assert.deepEqual(await tailscaleCredentials({ DS9_TAILSCALE_OAUTH_ID: "", DS9_TAILSCALE_OAUTH_SECRET: "s" }, k.run, "darwin"), { id: "kid", secret: "ksecret" });
  assert.deepEqual(k.calls.map(c => c.opts), [{ timeoutMs: 15_000 }, { timeoutMs: 15_000 }]);

  assert.equal(await tailscaleCredentials({}, keychain().run, "linux"), undefined);
  const missing = new FakeRunner([[["security", "find-generic-password", "-s", "ds9-tailscale-oauth-id"], { stdout: "kid\n" }], [["security", "find-generic-password", "-s", "ds9-tailscale-oauth-secret"], { code: 44 }]]);
  assert.equal(await tailscaleCredentials({}, missing.run, "darwin"), undefined);
  const empty = new FakeRunner([[["security"], { stdout: "\n" }]]);
  assert.equal(await tailscaleCredentials({}, empty.run, "darwin"), undefined);
  const throwing: typeof none.run = async () => { throw new Error("timed out"); };
  assert.equal(await tailscaleCredentials({}, throwing, "darwin"), undefined);
});

test("every request carries an abort signal", async () => {
  const signals: unknown[] = [];
  const answers = [
    () => ({ access_token: "plain-token-xyz", expires_in: 3600 }),
    () => ({ key: "tskey-auth-abc" }),
    () => ({ devices: [device("1", "ds9-a")] }),
    () => ({}),
  ];
  const fetchFn = (async (_url: string, init: RequestInit = {}) => { signals.push(init.signal); return new Response(JSON.stringify(answers.shift()!()), { status: 200 }); }) as typeof fetch;
  const api = new TailscaleApi(async () => ({ id: "i", secret: "plain-secret-xyz" }), fetchFn);
  await api.mintKey();
  await api.free("ds9-a");
  assert.equal(signals.length, 4);
  for (const signal of signals) assert.ok(signal instanceof AbortSignal);
});

test("a secret and a token that do not look like keys are redacted from a network failure's text", async () => {
  for (const secret of ["plain-secret-xyz", "tskey-client-abc.def+ghi"]) {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ access_token: "plain-token+xyz", expires_in: 3600 }), { status: 200 });
      throw new Error(`reset: tskey-auth-abc ${secret} plain-token+xyz`);
    }) as typeof fetch;
    const api = new TailscaleApi(async () => ({ id: "i", secret }), fetchFn);
    await assert.rejects(api.mintKey(), (e: Ds9Error) => {
      for (const leak of ["tskey-auth-abc", secret, "plain-token+xyz", "def+ghi", "abc.def"]) assert.ok(!e.message.includes(leak), `${leak} in: ${e.message}`);
      return e.message.includes("<redacted>");
    });
  }
});

test("a key without an id still comes back, with no id", async () => {
  const { api } = setup({ "POST /api/v2/oauth/token": tokenReply(), "POST /api/v2/tailnet/-/keys": { body: { key: "tskey-auth-abc" } } });
  assert.deepEqual(await api.mintKey(), { key: "tskey-auth-abc" });
});

test("deleteKey deletes the key by its id, and a key already gone counts as deleted", async () => {
  const { api, sent } = setup({
    "POST /api/v2/oauth/token": tokenReply(),
    "DELETE /api/v2/tailnet/-/keys/k1": [{ status: 200 }, { status: 404 }, { status: 500 }],
  });
  await api.deleteKey("k1");
  assert.equal(sent.at(-1)!.method, "DELETE");
  await api.deleteKey("k1");
  await assert.rejects(api.deleteKey("k1"), (e: Ds9Error) => e.step === "tailnet" && /answered 500/.test(e.message));
});

test("deleteKey puts the id in the path safely", async () => {
  const { api, sent } = setup({ "POST /api/v2/oauth/token": tokenReply(), "DELETE /api/v2/tailnet/-/keys/a%2Fb": { status: 200 } });
  await api.deleteKey("a/b");
  assert.equal(sent.at(-1)!.url, `${BASE}/api/v2/tailnet/-/keys/a%2Fb`);
});
