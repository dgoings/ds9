// Live checks for the agent and move plan, the API half.
// docs/superpowers/plans/2026-11-27-ds9-agent-and-move.md, Task 1.
// One stage per call. Sandboxes are named ds9-live-c<n>.
//
//   node s10-step3.mjs c2-start    start a process through the API and leave
//   node s10-step3.mjs c2-check    from a new process: did it finish
//   node s10-step3.mjs c3 <name>   the Claude CLI's stream-json output in a cloud sandbox, four ways
//   node s10-step3.mjs c5          create with an explicit rule for every host
//   node s10-step3.mjs c5-check    request example.org again (after `ds9 net allow`)
//   node s10-step3.mjs c8-renew    how a renewal counts, and what a refusal says
//   node s10-step3.mjs c8-more     a 23 hour renewal, the refusal's own words, and a run on a stopped sandbox
//   node s10-step3.mjs c8-make [keep|restart]   two sandboxes with a short limit: onTimeout keep, and restart
//   node s10-step3.mjs c8-look     their status, expiry and run, later
//   node s10-step3.mjs c9-label   is a process label unique within a sandbox
//   node s10-step3.mjs rm <name>   remove one cloud sandbox by its display name
//
// Nothing here prints a token.
import { client, keychain, scrub, removeCloud } from './lib.mjs';

const stage = process.argv[2];
const c = client();
const MIN = 60_000;

const find = async (name) => {
  for await (const s of c.allSandboxes({ query: { pageSize: 50 } })) {
    if (s.displayName === name) return c.get(s.name);
  }
  throw new Error(`no cloud sandbox named ${name}`);
};
const run = (sandbox, args, env) => sandbox.processes.run({ args, ...(env ? { env } : {}) }, { timeoutMs: 300_000 });
const sh = async (sandbox, script) => {
  const r = await run(sandbox, ['sh', '-c', script]);
  return `exit ${r.exitCode}: ${(r.stdout + r.stderr).trim()}`;
};
const timeouts = (s) => JSON.stringify(s.effectiveFeatures?.timeouts);
const describe = (e) => `${e?.code} ${e?.name}: ${e?.message}` +
  (e?.violations ? ` violations ${JSON.stringify(e.violations)}` : '');

// Each line's type, the field names of the first line and of the result
// line, and the few values the plan reads.
const summarize = (stdout) => {
  let first = true;
  stdout.split('\n').forEach((raw, i) => {
    if (!raw.trim()) return;
    let m;
    try { m = JSON.parse(raw); } catch { console.log(`line ${i + 1}: not JSON: ${raw.slice(0, 120)}`); return; }
    console.log(`line ${i + 1}: type=${m.type}${m.subtype ? ` subtype=${m.subtype}` : ''}${'session_id' in m ? ' has session_id' : ''}`);
    if (first) {
      first = false;
      console.log('  first line fields:', JSON.stringify(Object.keys(m).sort()));
      console.log('  first line model:', m.model);
    }
    if (m.type === 'result') {
      console.log('  result line fields:', JSON.stringify(Object.keys(m).sort()));
      console.log('  result:', JSON.stringify(m.result), 'is_error:', m.is_error, 'models:', JSON.stringify(Object.keys(m.modelUsage ?? {}).sort()));
    }
  });
};

try {
  if (stage === 'c2-start') {
    const sandbox = await c.kits.launchAndWait('claude', { displayName: 'ds9-live-c2', lifecycle: { timeoutMs: 60 * MIN, onTimeout: 'stop' } });
    console.log('created', sandbox.name, 'outputRetention', JSON.stringify(sandbox.effectiveFeatures?.outputRetention));
    const t = Date.now();
    const p = await sandbox.processes.start({ args: ['sh', '-c', 'sleep 60; echo done > /tmp/c2'], label: 'ds9' });
    console.log(`processes.start returned after ${Date.now() - t} ms:`, JSON.stringify({ name: p.name, status: p.status, state: p.state, pid: p.pid, label: p.label }));
    console.log('started at', new Date().toISOString(), '- leaving now');
  } else if (stage === 'c2-check') {
    const sandbox = await find('ds9-live-c2');
    console.log(new Date().toISOString(), '/tmp/c2:', await sh(sandbox, 'cat /tmp/c2'));
    const listed = [];
    for await (const p of sandbox.processes.all({})) listed.push({ label: p.label, status: p.status, exitCode: p.exitCode });
    console.log('processes the API lists:', JSON.stringify(listed.filter((p) => p.label === 'ds9')));
  } else if (stage === 'c3') {
    const token = keychain('ds9-claude-token');
    const sandbox = await find(process.argv[3]);
    const base = ['claude', '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions'];
    const cases = [
      ['with --model, -- before the prompt', [...base, '--model', 'claude-haiku-5-5', '--', 'Reply with the single word: pong']],
      ['a prompt that starts with a dash', [...base, '--model', 'claude-haiku-5-5', '--', '- say pong']],
      ['with --effort low', [...base, '--model', 'claude-haiku-5-5', '--effort', 'low', '--', 'Reply with the single word: pong']],
      ['with no --model', [...base, '--', 'Reply with the single word: pong']],
    ];
    for (const [label, args] of cases) {
      console.log(`== ${label}`);
      const r = await run(sandbox, args, { CLAUDE_CODE_OAUTH_TOKEN: token });
      summarize(scrub(r.stdout, token));
      console.log(`  exit ${r.exitCode}; stderr: ${scrub(r.stderr, token).trim().slice(0, 300)}`);
    }
  } else if (stage === 'c5') {
    let sandbox;
    try {
      sandbox = await c.kits.launchAndWait('claude', {
        displayName: 'ds9-live-c5', lifecycle: { timeoutMs: 60 * MIN, onTimeout: 'stop' },
        network: { policies: [{ mode: 'denyAll', allowNetworks: ['**'] }] },
      });
      console.log('accepted:', sandbox.name);
      console.log('effective network:', JSON.stringify(sandbox.effectiveFeatures?.network ?? sandbox.resource?.effectiveNetworkPolicy ?? null).slice(0, 600));
      console.log('example.org:', await sh(sandbox, "curl -sS -m 20 -o /dev/null -w '%{http_code}' https://example.org"));
    } catch (e) {
      console.log('refused or failed:', describe(e));
    }
  } else if (stage === 'c5-check') {
    const sandbox = await find('ds9-live-c5');
    console.log('example.org:', await sh(sandbox, "curl -sS -m 20 -o /dev/null -w '%{http_code}' https://example.org"));
    console.log('example.com:', await sh(sandbox, "curl -sS -m 20 -o /dev/null -w '%{http_code}' https://example.com"));
  } else if (stage === 'c8-renew') {
    let sandbox = await c.kits.launchAndWait('claude', { displayName: 'ds9-live-c8', lifecycle: { timeoutMs: 10 * MIN, onTimeout: 'stop' } });
    const left = (s) => `${Math.round((new Date(s.effectiveFeatures?.timeouts?.expiresAt).getTime() - Date.now()) / 1000)} s left`;
    console.log('created with 10 minutes:', timeouts(sandbox), left(sandbox));
    for (const [label, ms] of [['30 minutes', 30 * MIN], ['5 minutes (shorter)', 5 * MIN], ['25 hours', 25 * 60 * MIN], ['24 hours', 24 * 60 * MIN]]) {
      try {
        await sandbox.renewTimeout({ timeoutMs: ms });
        sandbox = await c.get(sandbox.name);
        console.log(`renew ${label}: accepted.`, timeouts(sandbox), left(sandbox));
      } catch (e) {
        console.log(`renew ${label}: refused. ${describe(e)}`);
      }
    }
  } else if (stage === 'c8-more') {
    let sandbox = await find('ds9-live-c8');
    try {
      await sandbox.renewTimeout({ timeoutMs: 23 * 60 * MIN });
      sandbox = await c.get(sandbox.name);
      console.log('renew 23 hours: accepted.', timeouts(sandbox));
    } catch (e) {
      console.log('renew 23 hours: refused.', describe(e), 'fields:', JSON.stringify(Object.keys(e ?? {})), JSON.stringify(e?.details ?? e?.decoded ?? null)?.slice(0, 600));
    }
    try {
      await sandbox.renewTimeout({ timeoutMs: 25 * 60 * MIN });
    } catch (e) {
      console.log('renew 25 hours: refused.', describe(e), 'fields:', JSON.stringify(Object.keys(e ?? {})), JSON.stringify(e?.details ?? e?.decoded ?? null)?.slice(0, 600));
    }
    // A stopped sandbox: does running a process start it again (autoResume)?
    await sandbox.stop();
    await (await c.get(sandbox.name)).waitUntilStopped();
    sandbox = await c.get(sandbox.name);
    console.log('after stop:', String(sandbox.status), timeouts(sandbox));
    try {
      console.log('run on the stopped sandbox:', await sh(sandbox, 'echo ran'));
      sandbox = await c.get(sandbox.name);
      console.log('then:', String(sandbox.status), timeouts(sandbox));
    } catch (e) {
      console.log('run on the stopped sandbox: refused.', describe(e));
    }
  } else if (stage === 'c8-make') {
    // sbx's help says restart needs a limit of at least an hour, so it gets 60 minutes when 2 is refused.
    for (const [name, onTimeout, tries] of [['ds9-live-c8k', 'keep', [2, 60]], ['ds9-live-c8r', 'restart', [2, 60]]]) {
      if (process.argv[3] && process.argv[3] !== onTimeout) continue;
      let made = false;
      for (const minutes of tries) {
        try {
          const sandbox = await c.kits.launchAndWait('claude', { displayName: name, lifecycle: { timeoutMs: minutes * MIN, onTimeout } });
          console.log(`${name}: created with ${minutes} minutes, onTimeout ${onTimeout}:`, timeouts(sandbox));
          await sandbox.processes.start({ args: ['sh', '-c', 'echo $$ > /tmp/c8.pid; cat /proc/sys/kernel/random/boot_id > /tmp/c8.boot; sleep 1200'], label: 'ds9' });
          console.log(`${name}: run started at`, new Date().toISOString());
          made = true;
          break;
        } catch (e) {
          console.log(`${name}: ${minutes} minutes refused or failed: ${describe(e)}`);
        }
      }
      if (!made) console.log(`${name}: not made`);
    }
  } else if (stage === 'c8-look') {
    for (const name of ['ds9-live-c8k', 'ds9-live-c8r']) {
      try {
        const sandbox = await find(name);
        console.log(new Date().toISOString(), `${name}: status ${sandbox.status}`, timeouts(sandbox));
        if (String(sandbox.status) === 'running') {
          console.log(`  ${name}:`, await sh(sandbox, 'if [ -f /tmp/c8.pid ]; then if kill -0 "$(cat /tmp/c8.pid)" 2>/dev/null; then echo "the run is alive"; else echo "the run is gone"; fi; else echo "no /tmp/c8.pid"; fi; echo "boot then: $(cat /tmp/c8.boot 2>/dev/null) now: $(cat /proc/sys/kernel/random/boot_id)"; uptime'));
        }
      } catch (e) {
        console.log(`${name}: ${describe(e)}`);
      }
    }
  } else if (stage === 'c9-label') {
    const sandbox = await c.kits.launchAndWait('claude', { displayName: 'ds9-live-c9', lifecycle: { timeoutMs: 30 * MIN, onTimeout: 'stop' } });
    try {
      const tries = [['label ds9', { label: 'ds9' }], ['label ds9 again, the first still going', { label: 'ds9' }], ['no label', {}], ['no label again', {}],
        ['label ds9-a', { label: 'ds9-a' }], ['label ds9-b', { label: 'ds9-b' }]];
      for (const [what, extra] of tries) {
        try {
          const p = await sandbox.processes.start({ args: ['sleep', '5'], ...extra });
          console.log(`${what}: started.`, JSON.stringify({ name: p.name, label: p.label, state: p.state }));
        } catch (e) { console.log(`${what}: refused. ${describe(e)}`); }
      }
      await new Promise((r) => setTimeout(r, 8000));
      try {
        const p = await sandbox.processes.start({ args: ['sleep', '1'], label: 'ds9' });
        console.log('label ds9 after the first one exited: started.', JSON.stringify({ name: p.name, label: p.label }));
      } catch (e) { console.log(`label ds9 after the first one exited: refused. ${describe(e)}`); }
    } finally {
      await removeCloud(c, sandbox.name);
      console.log('removed ds9-live-c9');
    }
  } else if (stage === 'rm') {
    const sandbox = await find(process.argv[3]);
    await removeCloud(c, sandbox.name);
    console.log('removed', process.argv[3]);
  } else {
    console.log('unknown stage; see the header of this file');
    process.exitCode = 2;
  }
} catch (e) {
  console.log('ERROR', describe(e));
  process.exitCode = 1;
} finally {
  await c.close();
}
