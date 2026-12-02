// Live check for cloud kits, plan docs/superpowers/plans/2026-12-02-ds9-cloud-kits.md Task 1.
//   node s13-cloud-kits.mjs image <display name>            core.image of a sandbox
//   node s13-cloud-kits.mjs rm <display name>               delete it and wait
//   node s13-cloud-kits.mjs create <display name> <image> <cpus> <memoryMib>
//                                                           create from the image with the claude kit
//                                                           inline and a deny-all policy, then probe it
// Prints names, statuses, timings and yes/no answers only.
import fs from 'node:fs';
import { client, removeCloud } from './lib.mjs';

const HOSTS = ['github.com:443', 'api.github.com:443', 'downloads.claude.ai:443', 'api.anthropic.com:443',
  'tailscale.com:443', '*.tailscale.com:443', 'acme-v02.api.letsencrypt.org:443',
  'release-assets.githubusercontent.com:443', 'objects.githubusercontent.com:443'];

function bundled(name) {
  const src = fs.readFileSync('node_modules/@docker/sandboxes/dist/sandboxes-client.js', 'utf8');
  const line = src.split('\n').find((l) => l.startsWith('const bundledKits = '));
  const kits = JSON.parse(line.slice('const bundledKits = '.length).replace(/;\s*$/, ''));
  return Uint8Array.from(Buffer.from(kits.find((k) => k.name === name).inline, 'base64'));
}

const c = client();
async function find(displayName) {
  for await (const s of c.allSandboxes({ query: { pageSize: 50 } })) if (s.displayName === displayName) return c.get(s.name);
  throw new Error(`no sandbox with display name ${displayName}`);
}
async function sh(sandbox, script, timeoutMs = 120_000) {
  const r = await sandbox.processes.run({ args: ['sh', '-c', script] }, { timeoutMs });
  return (r.stdout + r.stderr).trim();
}

const [mode, name, image, cpus, mem] = process.argv.slice(2);
if (mode === 'image') {
  const s = await find(name);
  console.log('name', s.name, 'image', s.core?.image ?? '(none)', 'imageRef', s.core?.imageRef ?? '(none)');
} else if (mode === 'rm') {
  const t = Date.now(); const s = await find(name); await removeCloud(c, s.name); console.log('removed in', Date.now() - t, 'ms');
} else if (mode === 'create') {
  const t = Date.now();
  const input = {
    image, displayName: name,
    kits: [{ artifact: { ref: { ref: 'claude', kind: 'sandbox' }, inline: bundled('claude') } }],
    lifecycle: { timeoutMs: 30 * 60 * 1000, onTimeout: 'delete' },
    network: { policies: [{ mode: 'denyAll', allowNetworks: HOSTS }] },
    labels: { ds9: '1', purpose: 'spike' },
  };
  if (!process.env.NO_PLATFORM) input.platform = { os: 'linux', architecture: 'arm64' };
  if (cpus !== '-') input.resources = { cpus: Number(cpus), memoryMib: Number(mem) };
  let s;
  try { s = await c.create(input); } catch (e) { console.log('create refused:', JSON.stringify(e.raw ?? e.message).slice(0, 600)); process.exit(1); }
  if (typeof s.waitUntilRunning === 'function') s = await s.waitUntilRunning();
  console.log('running in', Date.now() - t, 'ms');
  console.log('uname:', await sh(s, 'uname -m'));
  console.log('SBX_CRED_ANTHROPIC_MODE set:', await sh(s, '[ -n "${SBX_CRED_ANTHROPIC_MODE:-}" ] && echo "yes ($SBX_CRED_ANTHROPIC_MODE)" || echo no'));
  console.log('tailscaled running:', await sh(s, 'pgrep -x tailscaled >/dev/null && echo yes || echo no'));
  console.log('T3 answers on 3773:', await sh(s, 'curl -s -m 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:3773/ || echo no'));
  console.log('T3 settings.json:', await sh(s, '[ -e /home/agent/.t3/userdata/settings.json ] && echo yes || echo no'));
  console.log('kits agent context:', await sh(s, 'ls /home/agent/.claude/kits-agent-context/ 2>/dev/null | tr "\\n" " " || true; echo'));
  console.log('ds9-tailscaled present:', await sh(s, 'ls -l /usr/local/bin/ds9-tailscaled 2>&1 | cut -c1-60'));
  await sh(s, 'nohup sudo -n /usr/local/bin/ds9-tailscaled >/tmp/td.log 2>&1 & sleep 5; echo started');
  console.log('tailscaled after start:', await sh(s, 'pgrep -x tailscaled >/dev/null && echo yes || echo no'));
  for (const h of ['login.tailscale.com', 'derp1.tailscale.com', 'controlplane.tailscale.com', 'example.org'])
    console.log(h + ':', await sh(s, `curl -sS -m 30 -o /dev/null -w "%{http_code}" https://${h}/ 2>&1 | tail -c 80; echo`));
} else throw new Error('unknown mode');
