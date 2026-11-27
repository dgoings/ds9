// Spike S7: do sbx and the API see each other's sandboxes? Plan Task 5.
//
//   node s7-visibility.mjs list           every cloud sandbox the API sees
//   node s7-visibility.mjs drive <name>   on the sandbox with that display
//                                         name: run, renew, stop, start, delete
//   node s7-visibility.mjs make <name> [arch] [agent]   launch the claude kit under
//                                         that display name (arch: arm64 or
//                                         amd64), write a file, leave it
import { client } from './lib.mjs';

const [mode = 'list', wanted, arch, agent] = process.argv.slice(2);
const c = client();

async function find(displayName) {
  for await (const s of c.allSandboxes({ query: { pageSize: 50 } })) {
    if (s.displayName === displayName) return c.get(s.name);
  }
  return undefined;
}

// Run one operation, print how it went, and carry on either way.
async function step(label, fn) {
  const t = Date.now();
  try {
    const out = await fn();
    console.log(`${label}: ok in ${Date.now() - t} ms${out ? ` ${out}` : ''}`);
    return true;
  } catch (error) {
    console.log(`${label}: FAILED ${error?.name} ${String(error?.message).slice(0, 300)}`);
    return false;
  }
}

try {
  if (mode === 'list') {
    let n = 0;
    for await (const s of c.allSandboxes({ query: { pageSize: 50 } })) {
      n++;
      console.log(JSON.stringify({ name: s.name, displayName: s.displayName, status: s.status }));
    }
    console.log('cloud sandboxes:', n);
  } else if (mode === 'drive') {
    let sandbox = await find(wanted);
    if (!sandbox) throw new Error(`the API lists no sandbox with display name ${wanted}`);
    console.log(JSON.stringify({
      name: sandbox.name, displayName: sandbox.displayName, status: sandbox.status,
      image: sandbox.core?.image, platform: sandbox.core?.platform,
      kits: (sandbox.core?.appliedKits ?? []).map((k) => k.ref ?? k.name),
      timeouts: sandbox.effectiveFeatures?.timeouts,
    }));
    await step('run', async () => {
      const r = await sandbox.processes.run({ args: ['echo', 'from-api'] }, { timeoutMs: 120_000 });
      return `exit ${r.exitCode} ${JSON.stringify(r.stdout.trim())}`;
    });
    await step('renew timeout', async () => {
      sandbox = await sandbox.renewTimeout({ timeoutMs: 60 * 60 * 1000 });
      return JSON.stringify(sandbox.effectiveFeatures?.timeouts ?? null);
    });
    await step('stop', async () => {
      await sandbox.stop();
      sandbox = await (await c.get(sandbox.name)).waitUntilStopped();
      return sandbox.status;
    });
    await step('start', async () => {
      await sandbox.start();
      sandbox = await (await c.get(sandbox.name)).waitUntilRunning();
      return sandbox.status;
    });
    await step('run after start', async () => {
      const r = await sandbox.processes.run({ args: ['echo', 'from-api'] }, { timeoutMs: 120_000 });
      return `exit ${r.exitCode} ${JSON.stringify(r.stdout.trim())}`;
    });
    await step('delete', async () => {
      const latest = await c.get(sandbox.name);
      const deleting = await latest.delete();
      if (deleting) await deleting.waitUntilDeleted();
    });
  } else if (mode === 'make') {
    const sandbox = await c.kits.launchAndWait('claude', {
      displayName: wanted,
      lifecycle: { timeoutMs: 60 * 60 * 1000, onTimeout: 'stop' },
      ...(arch ? { platform: { os: 'linux', architecture: arch } } : {}),
      ...(agent ? { agent } : {}),
    });
    console.log(JSON.stringify({
      name: sandbox.name, displayName: sandbox.displayName, status: sandbox.status, platform: sandbox.core?.platform,
    }));
    const r = await sandbox.processes.run(
      { args: ['sh', '-c', 'echo from-api > "$HOME/s7.txt"; echo "$HOME/s7.txt"; cat "$HOME/s7.txt"; uname -m'] },
      { timeoutMs: 120_000 });
    console.log(`write: exit ${r.exitCode} ${JSON.stringify((r.stdout + r.stderr).trim())}`);
  }
} catch (error) {
  console.log('ERROR', error?.name, error?.message);
  if (error?.decoded) console.log('decoded', JSON.stringify(error.decoded).slice(0, 1200));
} finally {
  await c.close();
}
