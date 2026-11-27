// Spike S3, part 2: can the API create a sandbox from the cloud template
// that `sbx --cloud create --kit <v3 folder>` built? Plan Task 4.
//   node s3-images.mjs list
//   node s3-images.mjs create <image name> [withKit]
import fs from 'node:fs';
import { client, removeCloud } from './lib.mjs';
const c = client();
const [mode, imageName, withKit] = process.argv.slice(2);
function bundled(name) {
  const src = fs.readFileSync('node_modules/@docker/sandboxes/dist/sandboxes-client.js', 'utf8');
  const line = src.split('\n').find((l) => l.startsWith('const bundledKits = '));
  const kits = JSON.parse(line.slice('const bundledKits = '.length).replace(/;\s*$/, ''));
  return Uint8Array.from(Buffer.from(kits.find((k) => k.name === name).inline, 'base64'));
}
let sandbox;
try {
  if (mode === 'list') {
    for await (const i of c.images.all()) {
      const r = i.resource ?? i;
      console.log(r.name, '|', r.displayName, '|', r.status, '|', r.source, '|', r.imageRef ?? '', '|', JSON.stringify(r.platform ?? null));
    }
    const sb = await c.get(process.argv[3] ?? '').catch(() => null);
    if (sb) console.log('sandbox', sb.name, JSON.stringify({ kits: sb.core?.appliedKits, image: sb.resource?.image ?? sb.core?.image, imageRef: sb.core?.imageRef, platform: sb.core?.platform }).slice(0, 900));
  } else {
    const input = { image: imageName, displayName: 'ds9-s3-image', lifecycle: { timeoutMs: 3600_000, onTimeout: 'stop' } };
    if (withKit) input.kits = [{ artifact: { ref: { ref: 'claude', kind: 'sandbox' }, inline: bundled('claude') } }];
    const t0 = Date.now();
    sandbox = await (await c.create(input)).waitUntilRunning();
    console.log('created', sandbox.name, `in ${Date.now() - t0} ms`, JSON.stringify(sandbox.core?.appliedKits ?? null).slice(0, 300));
    const run = async (label, cmd) => {
      const r = await sandbox.processes.run({ args: ['sh', '-c', cmd] }, { timeoutMs: 120_000 });
      console.log(`${label}: exit ${r.exitCode} ${JSON.stringify((r.stdout + r.stderr).trim().slice(0, 300))}`);
    };
    await run('marker', 'cat /opt/ds9-marker; id -un; command -v claude; uname -m; echo mode=${SBX_CRED_ANTHROPIC_MODE:-unset}');
    await run('example.com', "curl -sS -m 15 -o /dev/null -w '%{http_code}' https://example.com 2>&1");
    await run('example.org', "curl -sS -m 15 -o /dev/null -w '%{http_code}' https://example.org 2>&1");
  }
} catch (error) {
  console.log('ERROR', error?.name, error?.message);
  if (error?.decoded) console.log('decoded', JSON.stringify(error.decoded).slice(0, 1200));
} finally {
  if (sandbox) await removeCloud(c, sandbox.name).catch((e) => console.log('remove failed:', e?.message));
  await c.close();
}
