// Spike: cloud network rules on sbx 0.55, where the account's network policy is in Docker governance
// (docs/spikes.md, "Cloud network rules under Docker governance"). Throwaway code. The Docker
// credentials come through DS9's own reader; nothing here prints them.
//
//   node spikes/ts/s15-governance.ts show <display name>   effective and exact rules, the governance
//                                                          policies that name the sandbox, the policy log
//   node spikes/ts/s15-governance.ts gov                   every governance policy, by name and shape
//   node spikes/ts/s15-governance.ts get <display name> <url>...   one request from inside for each url
//   node spikes/ts/s15-governance.ts set <display name> <policy no> <host>...   add hosts to the
//                                                          sandbox's own governance policy, no restart
//   node spikes/ts/s15-governance.ts restart <display name>   stop and start through the API, timed
import { Sandboxes, pat } from "@docker/sandboxes";
import { dockerCredentials } from "../../src/cli/credentials.ts";
import { spawnRunner } from "../../src/proc.ts";

const creds = await dockerCredentials(process.env, spawnRunner);
if (creds === undefined) throw new Error("no Docker credentials");
const c = new Sandboxes({ auth: pat({ username: creds.username, personalAccessToken: creds.token }) });
const scrub = (v: unknown): string => JSON.stringify(v, null, 1).split(creds.token).join("[token]").split(creds.username).join("[user]");
const [mode = "gov", wanted, ...rest] = process.argv.slice(2);

async function find(name: string) {
  for await (const s of c.allSandboxes({ query: { pageSize: 50 } })) if (s.displayName === name) return c.get(s.name);
  throw new Error(`no cloud sandbox ${name}`);
}
const idOf = (s: { name: string }): string => s.name.split("/").pop()!;
async function own(s: { name: string }) {
  const id = idOf(s);
  return (await c.governance.policies.list()).filter(p => String((p as { name?: unknown }).name ?? "").includes(id));
}

if (mode === "gov") {
  const all = await c.governance.policies.list();
  console.log("governance policies:", all.length);
  for (const p of all) {
    const x = p as Record<string, unknown>;
    console.log(scrub({ name: x.name, keys: Object.keys(x), allowlist: x.allowlist, denylist: x.denylist, scope: x.scope, appliesTo: x.appliesTo, targets: x.targets }).slice(0, 1500));
  }
} else if (mode === "show") {
  const s = await find(wanted!);
  console.log("id", s.name, "status", String(s.status));
  try { console.log("networkPolicies.get:", scrub(await s.networkPolicies.get())); } catch (e) { console.log("networkPolicies.get FAILED", (e as Error).name, String((e as Error).message).slice(0, 300), scrub((e as { decoded?: unknown }).decoded).slice(0, 500)); }
  const mine = await own(s);
  console.log("governance policies naming it:", mine.length);
  for (const p of mine) console.log(scrub(p).slice(0, 2500));
  try {
    const rows = [];
    for await (const e of s.networkPolicies.logs.all()) rows.push(e);
    console.log("log:", scrub(rows).slice(0, 1500));
  } catch (e) { console.log("log FAILED", (e as Error).name, String((e as Error).message).slice(0, 300)); }
} else if (mode === "get") {
  const s = await find(wanted!);
  for (const url of rest) {
    const r = await s.processes.run({ args: ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "-m", "10", url] }, { timeoutMs: 30_000 });
    console.log(url, r.stdout || "-", r.exitCode, r.stderr.slice(0, 200));
  }
} else if (mode === "set") {
  const s = await find(wanted!);
  const n = rest[0]!;
  const p = (await own(s)).find(x => String((x as { name?: unknown }).name).endsWith(`network policy ${n}`));
  if (p === undefined) throw new Error(`no governance policy ${n} of its own`);
  const { id, orgName: _o, userId: _u, createdAt: _c, updatedAt: _d, ...body } = structuredClone(p) as Record<string, unknown> & { id: string };
  const rule = (body as { allowlist: { rules: { resources: string[] }[] } }).allowlist.rules[0]!;
  rule.resources = [...new Set([...rule.resources, ...rest.slice(1)])];
  const t = Date.now();
  await c.governance.policies.update(id, body as never);
  console.log(`update of ${String((p as { name?: unknown }).name)} accepted in ${Date.now() - t} ms`);
} else if (mode === "restart") {
  let s = await find(wanted!);
  let t = Date.now();
  await s.stop();
  s = await (await c.get(s.name)).waitUntilStopped();
  console.log(`stopped in ${Date.now() - t} ms`);
  t = Date.now();
  await s.start();
  s = await (await c.get(s.name)).waitUntilRunning();
  console.log(`started in ${Date.now() - t} ms, status ${String(s.status)}`);
} else throw new Error(`unknown mode ${mode}`);
