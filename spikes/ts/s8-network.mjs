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
//   node s8-network.mjs allow-restart <display name> <host:port> [1|2]
//                                               the laptop-off route: add the
//                                               host to the sandbox's own
//                                               policy, stop, start
//   node s8-network.mjs allow-keep <display name> <host:port>...
//                                               allow with sbx, keeping the
//                                               rules it was created with
//   node s8-network.mjs restart <display name>  stop and start through the API
//   node s8-network.mjs probe <display name>    files, working folder, output
//                                               limit and the secrets listing
//   node s8-network.mjs rm <display name>       delete it and wait
import { client, removeCloud, sbx } from './lib.mjs';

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
      resources: { cpus: 2, memoryMib: 4096 },
      labels: { ds9: '1', purpose: 'spike' },
    });
    console.log('created', sandbox.name, `in ${Date.now() - t} ms`);
  } else if (mode === 'get') {
    await request(await find(wanted), rest[0]);
  } else if (mode === 'allow-restart') {
    let sandbox = await find(wanted);
    const id = sandbox.name.split('/').pop();
    const all = await c.governance.policies.list();
    const own = all.filter((p) => String(p.name ?? p.displayName ?? '').includes(id));
    console.log('policies naming this sandbox:', own.map((p) => p.name ?? p.displayName));
    // Policy 1 holds the hosts given at create. Policy 2 holds the kit's own
    // hosts; a host added there was still refused after a restart.
    const policy = own.find((p) => String(p.name).endsWith(`network policy ${rest[1] ?? '1'}`));
    if (!policy) throw new Error('no policy of its own with that number');
    console.log('hosts before:', short(policy.allowlist.rules[0].resources, 400));
    const { id: policyId, orgName, userId, createdAt, updatedAt, ...body } = structuredClone(policy);
    body.allowlist.rules[0].resources = [...new Set([...body.allowlist.rules[0].resources, rest[0]])];
    let t = Date.now();
    await c.governance.policies.update(policyId, body);
    console.log(`update accepted in ${Date.now() - t} ms`);
    t = Date.now();
    await sandbox.stop();
    sandbox = await (await c.get(sandbox.name)).waitUntilStopped();
    console.log(`stopped in ${Date.now() - t} ms`);
    t = Date.now();
    await sandbox.start();
    sandbox = await (await c.get(sandbox.name)).waitUntilRunning();
    console.log(`started in ${Date.now() - t} ms`);
    await request(sandbox, rest[0].replace(/:443$/, ''));
  } else if (mode === 'allow-keep') {
    // sbx's allow replaces the rules an API-made sandbox was created with,
    // so read those first and send them along with the new host.
    const sandbox = await find(wanted);
    const before = ((await sandbox.networkPolicies.get()).effective?.allowNetworks ?? []).map((r) => r.network ?? r.rule ?? r);
    console.log('rules before:', before.length, 'layers:', [...new Set(((await sandbox.networkPolicies.get()).effective?.allowNetworks ?? []).map((r) => r.layer))]);
    const all = [...new Set([...before, ...rest])];
    const r = sbx(['--cloud', 'policy', 'allow', 'network', '--sandbox', wanted, all.join(',')]);
    console.log(`sbx allow of ${all.length} hosts: exit ${r.code}`, (r.stderr || '').trim().slice(0, 200));
  } else if (mode === 'restart') {
    let sandbox = await find(wanted);
    let t = Date.now();
    await sandbox.stop();
    sandbox = await (await c.get(sandbox.name)).waitUntilStopped();
    console.log(`stopped in ${Date.now() - t} ms`);
    t = Date.now();
    await sandbox.start();
    sandbox = await (await c.get(sandbox.name)).waitUntilRunning();
    console.log(`started in ${Date.now() - t} ms`);
  } else if (mode === 'probe') {
    const sandbox = await find(wanted);
    let listed;
    for await (const s of c.allSandboxes({ query: { pageSize: 50 } })) if (s.displayName === wanted) listed = s;
    console.log('list item keys:', Object.keys(listed), 'status:', listed.status, 'core.status:', listed.core?.status,
      'createdAt:', listed.createdAt ?? listed.core?.createdAt, 'expiresAt:', short(listed.effectiveFeatures?.timeouts));
    await sandbox.files.write('/tmp/ds9 probe.bin', new Uint8Array([0, 1, 2, 255]));
    console.log('files.read bytes:', Array.from(await sandbox.files.read('/tmp/ds9 probe.bin')));
    const big = new Uint8Array(3 * 1024 * 1024).fill(97);
    let t = Date.now();
    await sandbox.files.write('/tmp/big.bin', big);
    console.log(`files.write 3 MiB in ${Date.now() - t} ms`);
    try { console.log('files.read 3 MiB:', (await sandbox.files.read('/tmp/big.bin')).length); }
    catch (error) { console.log('files.read 3 MiB FAILED', error?.name, String(error?.message).slice(0, 160)); }
    try { console.log('files.read 3 MiB with maxBytes:', (await sandbox.files.read('/tmp/big.bin', { maxBytes: 8 * 1024 * 1024 })).length); }
    catch (error) { console.log('files.read with maxBytes FAILED', error?.name, String(error?.message).slice(0, 160)); }
    let r = await sandbox.processes.run({ args: ['pwd'], workingDir: '/tmp', env: { DS9_PROBE: 'x' } }, { timeoutMs: 60_000 });
    console.log('workingDir:', r.stdout.trim(), 'incomplete:', r.incomplete);
    r = await sandbox.processes.run({ args: ['sh', '-c', 'head -c 2000000 /dev/zero | tr "\\0" a'] }, { timeoutMs: 60_000 });
    console.log('2 MB of output, default limit:', r.stdout.length, 'incomplete:', r.incomplete);
    r = await sandbox.processes.run({ args: ['sh', '-c', 'head -c 2000000 /dev/zero | tr "\\0" a'] }, { timeoutMs: 60_000, maxOutputBytes: 16 * 1024 * 1024 });
    console.log('2 MB of output, maxOutputBytes 16 MiB:', r.stdout.length, 'incomplete:', r.incomplete);
    let n = 0; let keys;
    for await (const secret of c.secrets.all()) { n++; keys ??= Object.keys(secret); }
    console.log('secrets:', n, 'fields:', keys);
    console.log('labels:', short(sandbox.labels ?? sandbox.core?.labels));
  } else if (mode === 'rm') {
    const sandbox = await find(wanted);
    await removeCloud(c, sandbox.name);
    console.log('removed', wanted);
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
