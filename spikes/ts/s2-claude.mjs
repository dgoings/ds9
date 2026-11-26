// Spike S2: the Claude CLI headless in an API-made sandbox on a
// setup-token token. Plan Task 3.
//
//   node s2-claude.mjs a    token as an environment variable of one process
//   node s2-claude.mjs b1   token as a stored secret, serviceType "anthropic"
//   node s2-claude.mjs b3   token as the bootstrap access token of an OAuth secret
//   node s2-claude.mjs b2   token as a custom stored secret, injected as a
//                           header for api.anthropic.com
import { client, keychain, scrub, removeCloud } from './lib.mjs';

const part = process.argv[2] ?? 'a';
const token = keychain('ds9-claude-token');
const c = client();
const show = (label, r) =>
  console.log(`${label}: exit ${r.exitCode}${r.incomplete ? ' (incomplete)' : ''}\n` +
    scrub(`${r.stdout}${r.stderr ? `\n[stderr] ${r.stderr}` : ''}`, token).trim());

// Print the fields of Claude's JSON result that the spike needs.
const brief = (label, r) => {
  try {
    const j = JSON.parse(r.stdout);
    console.log(`${label}: exit ${r.exitCode}`, JSON.stringify({
      result: j.result, is_error: j.is_error, api_error_status: j.api_error_status,
      session_id: j.session_id, models: Object.keys(j.modelUsage ?? {}), duration_ms: j.duration_ms,
    }));
  } catch {
    show(label, r);
  }
};

const CLAUDE = ['claude', '-p', 'Reply with the single word: pong', '--output-format', 'json',
  '--permission-mode', 'bypassPermissions'];
// Any OAuth token on disk, without sending a piece of ours as an argument.
const LEAK = ['sh', '-c',
  "grep -rlE 'sk-ant-oat[0-9]*-[A-Za-z0-9_-]{20,}' /home /root /tmp 2>/dev/null | head; echo leak-scan-done"];
const lifecycle = { timeoutMs: 60 * 60 * 1000, onTimeout: 'stop' };

let sandbox;
let secret;
const t0 = Date.now();
try {
  if (part === 'a') {
    sandbox = await c.kits.launchAndWait('claude', { displayName: 'ds9-s2a', lifecycle });
    console.log('created', sandbox.name, `in ${Date.now() - t0} ms`);
    show('whoami', await sandbox.processes.run({ args: ['sh', '-c', 'id -un; claude --version'] }, { timeoutMs: 120_000 }));
    const t = Date.now();
    brief('claude', await sandbox.processes.run(
      { args: CLAUDE, env: { CLAUDE_CODE_OAUTH_TOKEN: token } }, { timeoutMs: 300_000 }));
    console.log(`first reply after ${Date.now() - t} ms`);
    show('leak scan', await sandbox.processes.run({ args: LEAK }, { timeoutMs: 120_000 }));
  } else {
    const input = part === 'b1'
      ? { displayName: 'ds9-s2-claude', serviceType: 'anthropic', token: { value: token } }
      : part === 'b3'
      // The setup-token has no refresh token. Offer it as the bootstrap
      // access token of an OAuth secret, with a refresh token that can't work.
      ? {
          displayName: 'ds9-s2-claude',
          serviceType: 'anthropic',
          oauth: {
            refreshToken: 'ds9-spike-no-refresh-token',
            initialAccessToken: token,
            // Claude Code's public OAuth client id.
            clientId: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
            expiresAt: new Date(Date.now() + 300 * 24 * 3600 * 1000).toISOString(),
          },
        }
      : {
          displayName: 'ds9-s2-claude',
          custom: {
            value: token,
            injection: {
              hosts: ['api.anthropic.com'],
              header: 'Authorization',
              format: 'Bearer %s',
              envVar: 'CLAUDE_CODE_OAUTH_TOKEN',
              placeholderTemplate: 'sk-ant-oat01-{rand}',
            },
          },
        };
    secret = await c.secrets.create(input);
    console.log('secret', secret.name, 'type', secret.resource?.type, 'placeholder', secret.resource?.placeholder);
    sandbox = await c.kits.launchAndWait('claude', {
      displayName: `ds9-s2${part}`, lifecycle, storage: { secrets: [secret.name] },
    });
    console.log('created', sandbox.name, `in ${Date.now() - t0} ms`);
    show('env names', await sandbox.processes.run(
      { args: ['sh', '-c', "env | grep -iE 'anthropic|claude' | sed -E 's/=(.{0,18}).*/=\\1…/'"] },
      { timeoutMs: 120_000 }));
    const t = Date.now();
    brief('claude', await sandbox.processes.run(
      { args: CLAUDE, env: { CLAUDE_CODE_MAX_RETRIES: '1' } }, { timeoutMs: 300_000 }));
    console.log(`first reply after ${Date.now() - t} ms`);
    show('token in env', await sandbox.processes.run(
      { args: ['sh', '-c', "env | grep -cE 'sk-ant-oat[0-9]*-[A-Za-z0-9_-]{60,}'; true"] },
      { timeoutMs: 120_000 }));
    show('leak scan', await sandbox.processes.run({ args: LEAK }, { timeoutMs: 120_000 }));
  }
} catch (error) {
  console.log('ERROR', error?.name, scrub(error?.message, token));
  if (error?.violations) console.log('violations', scrub(JSON.stringify(error.violations), token));
  if (error?.decoded) console.log('decoded', scrub(JSON.stringify(error.decoded), token).slice(0, 800));
} finally {
  if (sandbox) await removeCloud(c, sandbox.name).catch((e) => console.log('remove sandbox failed:', e?.message));
  if (secret) {
    try {
      const latest = await c.secrets.get(secret.name);
      await latest.delete();
      console.log('secret removed');
    } catch (e) {
      console.log('remove secret failed:', e?.message);
    }
  }
  await c.close();
}
