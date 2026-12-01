// Live check: can a sandbox that reached the cloud by a move be given a
// stored secret afterwards? A secret does not travel with `sbx move`, and
// the API's update takes only a display name. The API can take a snapshot of
// a sandbox and start a new sandbox from it with launch overrides, and the
// overrides have a place for stored secrets.
//
//   node s11-secret-after-move.mjs names               the stored secrets' names and kinds, no values
//   node s11-secret-after-move.mjs direct <secret>     a new cloud sandbox with <secret>: is gh signed in
//   node s11-secret-after-move.mjs plain               a new cloud sandbox with no secret: is gh signed in
//   node s11-secret-after-move.mjs try <box> <secret>  snapshot <box>, start <box>-r from it with <secret>
//   node s11-secret-after-move.mjs swap <box>          remove <box>, rename <box>-r to <box>
//   node s11-secret-after-move.mjs late <box> <secret> snapshot <box>, remove it, then start <box> from the snapshot
//   node s11-secret-after-move.mjs look <box>          gh's exit codes and the marker in <box>
//   node s11-secret-after-move.mjs rm <box>            remove one cloud sandbox by its display name
//   node s11-secret-after-move.mjs rm-snap <name>      remove one snapshot by its display name
//
// <secret> is a stored secret's display name or its service type.
//
// Nothing here prints a token. Of `gh` only the exit codes are read.
import { client, removeCloud } from './lib.mjs';

const [stage, boxName, secretName] = process.argv.slice(2);
const c = client();

const find = async (name) => {
  for await (const s of c.allSandboxes({ query: { pageSize: 50 } })) {
    if (s.displayName === name) return c.get(s.name);
  }
  throw new Error(`no cloud sandbox named ${name}`);
};
const sh = async (sandbox, script) => {
  const r = await sandbox.processes.run({ args: ['sh', '-c', script] }, { timeoutMs: 120_000 });
  return `exit ${r.exitCode}: ${(r.stdout + r.stderr).trim()}`;
};
const describe = (e) => `${e?.code} ${e?.name}: ${e?.message}` +
  (e?.violations ? ` violations ${JSON.stringify(e.violations)}` : '');
const GH = 'gh auth status >/dev/null 2>&1; a=$?; gh api user >/dev/null 2>&1; b=$?; echo "gh auth status $a, gh api user $b"';
const NET = 'curl -s -o /dev/null -m 15 -w "%{http_code}" https://example.org; echo " example.org"; curl -s -o /dev/null -m 15 -w "%{http_code}" https://api.github.com; echo " api.github.com"';
const look = async (sandbox) => {
  console.log('  gh:', await sh(sandbox, GH));
  console.log('  net:', (await sh(sandbox, NET)).replace(/\n/g, ', '));
  console.log('  marker:', await sh(sandbox, 'cat /home/agent/ds9-s11-marker'));
  console.log('  transcripts:', await sh(sandbox, 'find /home/agent/.claude/projects -name "*.jsonl" 2>/dev/null | wc -l'));
  console.log('  features:', JSON.stringify(sandbox.effectiveFeatures));
  console.log('  labels:', JSON.stringify(sandbox.labels), 'agent:', sandbox.agent);
  console.log('  status:', sandbox.status, 'name:', sandbox.displayName);
};
const secretId = async (wanted) => {
  const found = [];
  for await (const s of c.secrets.all()) if (s.displayName === wanted || s.serviceType === wanted) found.push(s.name);
  if (found.length !== 1) throw new Error(`${found.length} stored secrets match ${wanted}`);
  return found[0];
};
const secs = (t) => `${Math.round((Date.now() - t) / 1000)} s`;

try {
  if (stage === 'names') {
    for await (const s of c.secrets.all()) {
      console.log(JSON.stringify({ displayName: s.displayName, serviceType: s.serviceType, type: s.type }));
    }
  } else if (stage === 'try') {
    const id = await secretId(secretName);
    const source = await find(boxName);
    console.log('source', boxName);
    await sh(source, `echo from-${boxName} > /home/agent/ds9-s11-marker`);
    await look(source);

    let t = Date.now();
    let snap;
    try {
      snap = await source.snapshot({ displayName: `${boxName}-snap` });
      snap = await snap.waitUntilReady({ timeoutMs: 600_000 });
    } catch (e) { console.log('snapshot refused:', describe(e)); throw e; }
    console.log(`snapshot ready after ${secs(t)}:`, JSON.stringify({ captureMode: snap.captureMode, bytes: String(snap.totalSizeBytes) }));
    console.log('source after the snapshot:', (await c.get(source.name)).status);

    t = Date.now();
    let made;
    try {
      made = await snap.restore({ displayName: `${boxName}-r`, launchOverrides: { features: { storedSecrets: { secrets: [id] } } } });
      made = await made.waitUntilRunning({ timeoutMs: 600_000 });
    } catch (e) { console.log('restore refused:', describe(e)); throw e; }
    console.log(`restored as ${boxName}-r after ${secs(t)}`);
    await look(made);
  } else if (stage === 'direct') {
    const id = await secretId(boxName);
    const sandbox = await c.kits.launchAndWait('claude', { displayName: 'ds9-live-s11d', lifecycle: { timeoutMs: 30 * 60_000, onTimeout: 'stop' }, storage: { secrets: [id] } });
    try { await look(sandbox); } finally { await removeCloud(c, sandbox.name); console.log('removed ds9-live-s11d'); }
  } else if (stage === 'plain') {
    const sandbox = await c.kits.launchAndWait('claude', { displayName: 'ds9-live-s11p', lifecycle: { timeoutMs: 30 * 60_000, onTimeout: 'stop' } });
    try { await look(sandbox); } finally { await removeCloud(c, sandbox.name); console.log('removed ds9-live-s11p'); }
  } else if (stage === 'swap') {
    const first = await find(boxName);
    const made = await find(`${boxName}-r`);
    let t = Date.now();
    await removeCloud(c, first.name);
    console.log(`removed the first ${boxName} after ${secs(t)}`);
    try {
      const renamed = await made.update({ displayName: boxName });
      console.log('renamed:', renamed.displayName, renamed.status);
    } catch (e) { console.log('rename refused:', describe(e)); throw e; }
    await look(await find(boxName));
  } else if (stage === 'late') {
    const id = await secretId(secretName);
    const source = await find(boxName);
    let snap = await source.snapshot({ displayName: `${boxName}-snap` });
    snap = await snap.waitUntilReady({ timeoutMs: 600_000 });
    await removeCloud(c, source.name);
    console.log('snapshot after its sandbox was removed:', (await c.snapshots.get(snap.name)).status);
    let made;
    try {
      made = await snap.restore({ displayName: boxName, launchOverrides: { features: { storedSecrets: { secrets: [id] } } } });
      made = await made.waitUntilRunning({ timeoutMs: 600_000 });
    } catch (e) { console.log('restore refused:', describe(e)); throw e; }
    console.log('restored under the same name');
    await look(made);
  } else if (stage === 'look') {
    await look(await find(boxName));
  } else if (stage === 'rm') {
    const sandbox = await find(boxName);
    await removeCloud(c, sandbox.name);
    console.log('removed', boxName);
  } else if (stage === 'rm-snap') {
    let n = 0;
    for await (const s of c.snapshots.all()) {
      if (s.displayName !== boxName) continue;
      await (await c.snapshots.get(s.name)).delete();
      n += 1;
    }
    console.log(`removed ${n} snapshot(s) named ${boxName}`);
  } else {
    console.log('unknown stage; see the header of this file');
    process.exitCode = 2;
  }
} catch (e) {
  console.log('failed:', describe(e));
  process.exitCode = 1;
}
