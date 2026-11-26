// Spike S3: how a DS9 kit reaches the API. Plan Task 4.
//
//   node s3-kits.mjs inline    claude (from the SDK's catalog) plus a marker
//                              mixin written in the v2 inline format
//   node s3-kits.mjs v3        the same, but the mixin says schemaVersion "3"
//   node s3-kits.mjs image <ref>   a prebuilt image, with imageRef
import fs from 'node:fs';
import { client, removeCloud } from './lib.mjs';

const mode = process.argv[2] ?? 'inline';
const c = client();
const enc = (o) => new TextEncoder().encode(JSON.stringify(o));

// The SDK doesn't export its catalog, so read the claude kit out of its source.
function bundled(name) {
  const src = fs.readFileSync('node_modules/@docker/sandboxes/dist/sandboxes-client.js', 'utf8');
  const line = src.split('\n').find((l) => l.startsWith('const bundledKits = '));
  const kits = JSON.parse(line.slice('const bundledKits = '.length).replace(/;\s*$/, ''));
  return Uint8Array.from(Buffer.from(kits.find((k) => k.name === name).inline, 'base64'));
}

const marker = (schemaVersion) => ({
  manifest: { schemaVersion, kind: 'mixin', name: 'ds9-marker' },
  caps: { network: { allow: ['example.com:443'] } },
  commands: {
    install: [{
      command: 'mkdir -p /opt && echo marker-1 > /opt/ds9-marker',
      user: '0',
      description: 'Write the DS9 marker',
    }],
  },
});

const lifecycle = { timeoutMs: 60 * 60 * 1000, onTimeout: 'stop' };
const curl = (host) => ['sh', '-c',
  `curl -sS -m 15 -o /dev/null -w '%{http_code}' https://${host} 2>&1; echo`];

let sandbox;
try {
  let input;
  if (mode === 'image') {
    input = { imageRef: process.argv[3], displayName: 'ds9-s3-image', resources: 'small', lifecycle };
  } else {
    input = {
      displayName: `ds9-s3-${mode}`,
      resources: 'small',
      lifecycle,
      kits: [
        { artifact: { ref: { ref: 'claude', kind: 'sandbox' }, inline: bundled('claude') } },
        { artifact: { ref: { ref: 'ds9-marker', kind: 'mixin' }, inline: enc(marker(mode === 'v3' ? '3' : '2')) } },
      ],
    };
  }
  const t0 = Date.now();
  const accepted = await c.create(input);
  sandbox = await accepted.waitUntilRunning();
  console.log('created', sandbox.name, `in ${Date.now() - t0} ms`);
  console.log('applied kits', JSON.stringify(sandbox.core?.appliedKits ?? null));
  const run = async (label, args) => {
    const r = await sandbox.processes.run({ args }, { timeoutMs: 120_000 });
    console.log(`${label}: exit ${r.exitCode} ${JSON.stringify((r.stdout + r.stderr).trim().slice(0, 300))}`);
  };
  await run('marker', ['sh', '-c', 'cat /opt/ds9-marker; id -un; command -v claude']);
  await run('example.com (allowed by the kit)', curl('example.com'));
  await run('example.org (not allowed)', curl('example.org'));
  await run('api.anthropic.com (claude kit)', curl('api.anthropic.com'));
} catch (error) {
  console.log('ERROR', error?.name, error?.message);
  if (error?.decoded) console.log('decoded', JSON.stringify(error.decoded).slice(0, 1500));
} finally {
  if (sandbox) await removeCloud(c, sandbox.name).catch((e) => console.log('remove failed:', e?.message));
  await c.close();
}
