// Helpers shared by the spike scripts. Throwaway code: see
// docs/superpowers/plans/2026-11-26-ds9-spikes.md.
import { spawnSync } from 'node:child_process';
import { pat, Sandboxes } from '@docker/sandboxes';

/** Read one generic password from the macOS keychain. Never logs the value. */
export function keychain(item) {
  const r = spawnSync('security', ['find-generic-password', '-s', item, '-w'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  const value = r.status === 0 ? r.stdout.trim() : '';
  if (!value) throw new Error(`keychain item ${item} is missing`);
  return value;
}

/** A client signed in with the Docker access token from the keychain. */
export function client() {
  return new Sandboxes({
    auth: pat({
      username: keychain('ds9-docker-username'),
      personalAccessToken: keychain('ds9-docker-pat'),
    }),
  });
}

/** Replace each secret's value in text with [token]. */
export function scrub(text, ...secrets) {
  let out = String(text ?? '');
  for (const s of secrets) if (s) out = out.split(s).join('[token]');
  return out;
}

/** Run the sbx CLI. Never throws on a non-zero exit. */
export function sbx(args, opts = {}) {
  const r = spawnSync('sbx', args, {
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 600_000,
    env: { ...process.env, ...(opts.env ?? {}) },
    input: opts.input,
  });
  return { code: r.status ?? 124, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Delete a cloud sandbox by name and wait until it is gone. A sandbox that
 * was just moved is still stopping and refuses the delete for up to a
 * minute, so a failed precondition is retried for 90 seconds.
 */
export async function removeCloud(c, name) {
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const latest = await c.get(name);
      const deleting = await latest.delete();
      if (deleting) await deleting.waitUntilDeleted();
      return;
    } catch (error) {
      const text = `${error?.name} ${error?.message}`;
      if (/NotFound|not.found|404/i.test(text)) return;
      if (!/precondition|conflict|hibernat|stopping/i.test(text) || Date.now() > deadline) throw error;
      await sleep(5_000);
    }
  }
}
