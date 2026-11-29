// Live check: can a sandbox that reached the cloud by a move be given a
// stored secret afterwards? A secret does not travel with `sbx move`, and
// the API's update takes only a display name. The API can take a snapshot of
// a sandbox and start a new sandbox from it with launch overrides, and the
// overrides have a place for stored secrets.
//
//   node s11-secret-after-move.mjs names               the stored secrets' names and kinds, no values
//   node s11-secret-after-move.mjs try <box> <secret>  snapshot <box>, start <box>-r from it with <secret>
//   node s11-secret-after-move.mjs look <box>          gh's exit codes and the marker in <box>
//   node s11-secret-after-move.mjs rm <box>            remove one cloud sandbox by its display name
//   node s11-secret-after-move.mjs rm-snap <name>      remove one snapshot by its display name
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
const look = async (sandbox) => {
  console.log('  gh:', await sh(sandbox, GH));
  console.log('  marker:', await sh(sandbox, 'cat /home/agent/ds9-s11-marker'));
  console.log('  home:', await sh(sandbox, 'ls -a /home/agent | tr "\\n" " "; ls /home/agent/.claude/projects 2>/dev/null | wc -l'));
  console.log('  features:', JSON.stringify(sandbox.effectiveFeatures));
  console.log('  status:', sandbox.status, 'created', String(sandbox.createdAt));
};
const secs = (t) => `${Math.round((Date.now() - t) / 1000)} s`;

try {
  if (stage === 'names') {
    for await (const s of c.secrets.all()) {
      console.log(JSON.stringify({ displayName: s.displayName, serviceType: s.serviceType, type: s.type }));
    }
  } else if (stage === 'try') {
    let secretId;
    for await (const s of c.secrets.all()) if (s.displayName === secretName) secretId = s.name;
    if (!secretId) throw new Error(`no stored secret named ${secretName}`);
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
      made = await snap.restore({ displayName: `${boxName}-r`, launchOverrides: { features: { storedSecrets: { secrets: [secretId] } } } });
      made = await made.waitUntilRunning({ timeoutMs: 600_000 });
    } catch (e) { console.log('restore refused:', describe(e)); throw e; }
    console.log(`restored as ${boxName}-r after ${secs(t)}`);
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
