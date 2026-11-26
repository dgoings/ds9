// Spike S8: network rules on a cloud sandbox, through the API. Plan Task 7.
//
//   node s8-network.mjs show <display name>     the sandbox's effective rules,
//                                               its policy log, and the
//                                               account's governance policies
//   node s8-network.mjs make <display name> [host ...]
//                                               launch the claude kit with a
//                                               deny-all policy that allows
//                                               the hosts, and leave it
//   node s8-network.mjs get <display name> <host>   one request from inside
//   node s8-network.mjs gov-delete <policy id>  remove a governance policy
import { client } from './lib.mjs';

const [mode = 'show', wanted, ...rest] = process.argv.slice(2);
const c = client();
const short = (value, n = 1500) => JSON.stringify(value, null, 1)?.slice(0, n);

async function find(displayName) {
  for await (const s of c.allSandboxes({ query: { pageSize: 50 } })) {
    if (s.displayName === displayName) return c.get(s.name);
  }
  throw new Error(`the API lists no sandbox with display name ${displayName}`);
}

async function request(sandbox, host) {
  const t = Date.now();
  const r = await sandbox.processes.run(
    { args: ['sh', '-c', `curl -sS -m 60 -o /dev/null -w '%{http_code}' https://${host} 2>&1; echo`] },
    { timeoutMs: 120_000 });
  console.log(`${host}: ${(r.stdout + r.stderr).trim().slice(0, 120)} (${Date.now() - t} ms)`);
}

try {
  if (mode === 'show') {
    const sandbox = await find(wanted);
    console.log('sandbox', sandbox.name);
    try {
      const policies = await sandbox.networkPolicies.get();
      const eff = policies.effective ?? {};
      console.log('effective mode:', eff.mode);
      console.log('effective allow:', short((eff.allowNetworks ?? []).map((r) => r.rule ?? r.network ?? r), 1200));
      console.log('effective deny:', short(eff.denyNetworks ?? []));
      console.log('one attributed rule in full:', short((eff.allowNetworks ?? []).at(-1)));
    } catch (error) {
      console.log('networkPolicies.get FAILED', error?.name, String(error?.message).slice(0, 300));
    }
    try {
      let n = 0;
      for await (const entry of sandbox.networkPolicies.logs.all()) {
        n++;
        console.log('log', JSON.stringify({
          resource: entry.resource, decision: entry.decision, count: entry.count, reason: entry.reason,
        }));
      }
      console.log('log entries:', n);
    } catch (error) {
      console.log('logs FAILED', error?.name, String(error?.message).slice(0, 300));
    }
    try {
      const list = await c.governance.policies.list();
      console.log('governance policies:', list.length);
      for (const p of list) console.log(short(p, 900));
    } catch (error) {
      console.log('governance.list FAILED', error?.name, String(error?.message).slice(0, 300));
    }
  } else if (mode === 'make') {
    const t = Date.now();
    const sandbox = await c.kits.launchAndWait('claude', {
      displayName: wanted,
      platform: { os: 'linux', architecture: 'arm64' },
      lifecycle: { timeoutMs: 60 * 60 * 1000, onTimeout: 'stop' },
      network: { policies: [{ mode: 'denyAll', allowNetworks: rest }] },
    });
    console.log('created', sandbox.name, `in ${Date.now() - t} ms`);
  } else if (mode === 'get') {
    await request(await find(wanted), rest[0]);
  } else if (mode === 'gov-delete') {
    const gone = await c.governance.policies.delete(wanted);
    console.log('deleted', gone?.id ?? wanted);
  }
} catch (error) {
  console.log('ERROR', error?.name, error?.message);
  if (error?.violations) console.log('violations', JSON.stringify(error.violations).slice(0, 800));
  if (error?.decoded) console.log('decoded', JSON.stringify(error.decoded).slice(0, 1200));
} finally {
  await c.close();
}
