// The Claude sign-ins a sandbox can use. Docker's proxy adds a stored sign-in that reaches the sandbox to each request
// to Claude, in place of any token, so the sandbox never holds it.
//
// sbx's own come first, as Docker documents: on the laptop, the one `sbx secret ls --service anthropic` lists, which
// reaches every laptop sandbox; in the cloud, the one `sbx --cloud secret set anthropic --oauth` stores, which the
// Docker API names docker-sbx:anthropic and which reaches a sandbox only when attached at create (docs/spikes.md,
// "sbx's own Claude login"). A cloud create attaches it when the account has it (src/core.ts). Where sbx has one,
// DS9 passes no token.
//
// Where sbx has none, the fallback: the `claude setup-token` token. A laptop sandbox gets it in the environment of the
// process that needs it. For cloud T3 threads, DS9 stores it as an `anthropic` secret of the OAuth kind in the Docker
// cloud account (docs/spikes.md, S2 part B3), attached at create.
//
// A record in the DS9 home says DS9 stored it, and from which token: a salted hash and the date, never the token. The
// secret is the account's and the record this laptop's: another laptop's store changes the secret in place. So the
// record also keeps the time the API gave the secret's material when this laptop stored it. The API's secrets hold no
// description of ours; that time is what this laptop can compare. It stays the same while sandboxes use the sign-in
// (measured on 2026-12-03: hours of cloud thread runs left it at the store's time).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Attached, CloudApi, CloudSecret, OAuthSecretInput } from "./cloud/api.ts";
import { Ds9Error, NoClaudeToken, isSandboxGone, usageDoc } from "./errors.ts";
import type { Runner } from "./proc.ts";
import { CLAUDE_SECRET, SBX_CLAUDE_SECRET } from "./claude.ts";
import type { ClaudeSignIns, SignInCheck, SignInStatus, StoreReport, Where } from "./types.ts";

export type { ClaudeSignIns, SignInCheck, SignInStatus, StoreReport };

export { CLAUDE_SECRET, SBX_CLAUDE_SECRET };
// Claude Code's public OAuth client id. The API refuses an OAuth secret without one.
export const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
// A setup-token token has no refresh token. A refresh with this one must fail, so expiresAt is kept well inside the
// token's year: no refresh is asked for before it.
export const NO_REFRESH = "ds9-no-refresh-token";
// DS9 doesn't know when the token was made, so the sign-in lasts 300 days from the day DS9 stored it.
export const SIGN_IN_DAYS = 300;
export const RECORD_FILE = "claude-signin.json";
const DAY_MS = 24 * 3600 * 1000;
const SERVICE = "anthropic";

// secretUpdatedAt: the secret's updatedAt from the API at this laptop's store. Records made before it was kept lack it.
export interface SignInRecord { version: 1; salt: string; hash: string; storedAt: string; expiresAt: string; secretUpdatedAt?: string }
export interface SignInDeps { api?: CloudApi; home: string; runner: Runner; now?: () => Date }

export function claudeSecret(token: string, at: Date): OAuthSecretInput {
  return {
    displayName: CLAUDE_SECRET, serviceType: SERVICE,
    oauth: { refreshToken: NO_REFRESH, initialAccessToken: token, clientId: CLAUDE_CLIENT_ID, expiresAt: new Date(at.getTime() + SIGN_IN_DAYS * DAY_MS).toISOString() },
  };
}

const digest = (salt: string, token: string): string => createHmac("sha256", Buffer.from(salt, "hex")).update(token).digest("hex");

export function matches(record: SignInRecord, token: string): boolean {
  const want = Buffer.from(record.hash, "hex");
  const got = Buffer.from(digest(record.salt, token), "hex");
  return want.length === got.length && timingSafeEqual(want, got);
}

// A record that is missing, can't be read or isn't one counts as none.
export function readRecord(home: string): SignInRecord | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(join(home, RECORD_FILE), "utf8")); } catch { return undefined; }
  const r = parsed as Partial<SignInRecord> | null;
  if (r === null || typeof r !== "object" || r.version !== 1) return undefined;
  if (typeof r.salt !== "string" || !/^[0-9a-f]{32,}$/.test(r.salt)) return undefined;
  if (typeof r.hash !== "string" || !/^[0-9a-f]{64}$/.test(r.hash)) return undefined;
  if (typeof r.storedAt !== "string" || typeof r.expiresAt !== "string") return undefined;
  if (r.secretUpdatedAt !== undefined && typeof r.secretUpdatedAt !== "string") return undefined;
  return r as SignInRecord;
}

function writeRecord(home: string, token: string, storedAt: string, expiresAt: string, secretUpdatedAt: string | undefined): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const salt = randomBytes(16).toString("hex");
  const record: SignInRecord = { version: 1, salt, hash: digest(salt, token), storedAt, expiresAt, ...(secretUpdatedAt === undefined ? {} : { secretUpdatedAt }) };
  const file = join(home, RECORD_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(record) + "\n", { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

const claudeOnes = (all: CloudSecret[]): CloudSecret[] => all.filter(s => s.serviceType === SERVICE);
// The account's Claude sign-ins that are neither DS9's nor sbx's.
const foreign = (all: CloudSecret[]): CloudSecret[] => claudeOnes(all).filter(s => s.displayName !== CLAUDE_SECRET && s.displayName !== SBX_CLAUDE_SECRET);
const sbxOne = (all: CloudSecret[]): CloudSecret | undefined => claudeOnes(all).find(s => s.displayName === SBX_CLAUDE_SECRET);
const ours = (all: CloudSecret[]): CloudSecret | undefined => claudeOnes(all).find(s => s.displayName === CLAUDE_SECRET);

// An API error's words, with any token-shaped text taken out. The cause is never kept: it may hold the request.
function said(e: unknown, token?: string): string {
  let text = e instanceof Error ? e.message : String(e);
  if (token !== undefined && token !== "") text = text.split(token).join("[token]");
  return text.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[token]");
}

// The names of the Claude sign-ins sbx stores on the laptop, one per line of `sbx secret ls --service anthropic -q`
// (docs/spikes.md, C4). Throws, with sbx's words, when it can't list them.
export async function sbxSignIns(runner: Runner): Promise<string[]> {
  const r = await runner(["sbx", "secret", "ls", "--service", SERVICE, "-q"]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || `sbx secret ls exited ${r.code}`);
  return r.stdout.split("\n").map(l => l.trim()).filter(l => l !== "");
}

// Whether sbx stores a Claude sign-in on the laptop. Undefined when it can't be told.
export async function hasSbxSignIn(runner: Runner): Promise<boolean | undefined> {
  try { return (await sbxSignIns(runner)).length > 0; } catch { return undefined; }
}

// On the laptop: sbx's stored sign-in when there is one, else the token. With neither, NoClaudeToken.
async function laptopCheck(runner: Runner, token: string | undefined): Promise<SignInCheck> {
  let names: string[];
  try { names = await sbxSignIns(runner); } catch (e) {
    const why = said(e, token);
    if (token === undefined) throw new NoClaudeToken(`, and DS9 couldn't check sbx for a stored Claude sign-in (${why})`);
    return { warning: `DS9 couldn't check sbx for a stored Claude sign-in (${why}), so this run passes your token. If sbx has one, it is used in its place` };
  }
  if (names.length > 0) return { use: "sbx" };
  if (token === undefined) throw new NoClaudeToken(", and sbx has no stored Claude sign-in on this laptop");
  return undefined;
}

// Did another store change DS9's secret after this laptop's? Unknown, and so not refused, when either time is missing.
const changedSince = (record: SignInRecord, secret: CloudSecret): boolean =>
  record.secretUpdatedAt !== undefined && secret.updatedAt !== undefined && record.secretUpdatedAt !== secret.updatedAt;

const USE_ANOTHER = "Run ds9 agent in a cloud sandbox made without it";

// What DS9's stored sign-in means for this token: why it would be sent in place of it, or undefined when it wouldn't.
function staleness(record: SignInRecord, token: string, stored: CloudSecret): "another token" | "changed" | undefined {
  if (!matches(record, token)) return "another token";
  return changedSince(record, stored) ? "changed" : undefined;
}

// Which Claude sign-in `ds9 agent` uses here, or why it must not run (see SignInCheck). A Claude sign-in that reaches
// the sandbox is sent in place of the token. On the laptop sbx's stored one reaches every sandbox, so a run uses it
// when there is one, and passes no token. In the cloud only a sign-in attached to the sandbox reaches it, not one only
// stored in the account (docs/spikes.md, "The secrets a cloud sandbox has attached"). So the check reads the
// sandbox's attached secrets. sbx's own is used, as on the laptop. One that is neither sbx's nor DS9's is refused,
// and so is one it can't name that may be a Claude sign-in. DS9's own is let through when this laptop stored it from
// this same token and nothing changed it since. What can't be read is not checked: the run goes on with the token,
// with a warning. With no token and no sbx sign-in to use, it throws NoClaudeToken.
export async function signInRefusal(deps: SignInDeps, where: Where, token: string | undefined, box: { name: string; id: string }): Promise<SignInCheck> {
  if (where === "local") return laptopCheck(deps.runner, token);
  const r = await cloudCheck(deps, token, box);
  if (token !== undefined || typeof r === "string" || (r !== undefined && "use" in r)) return r;
  throw new NoClaudeToken(r === undefined ? `, and ${box.name} has no Claude sign-in from sbx attached` : `, and DS9 couldn't tell whether ${box.name} has sbx's Claude sign-in attached`);
}

// With no token, only sbx's sign-in or a refusal counts: signInRefusal turns anything else into NoClaudeToken.
async function cloudCheck(deps: SignInDeps, token: string | undefined, box: { name: string; id: string }): Promise<SignInCheck> {
  const api = deps.api;
  if (api === undefined) return undefined;
  let attached: Attached;
  try { attached = await api.attachedSecrets(box.id); } catch (e) {
    // The id was looked up a moment ago. Gone now, the name may already be another sandbox's, with another sign-in.
    if (isSandboxGone(e)) return `${box.name} is gone, or was made again, since DS9 looked it up, so DS9 can't tell which Claude sign-in it has attached. Run ds9 agent again`;
    return { warning: `couldn't check which Claude sign-in ${box.name} has attached (${said(e, token)}). If one DS9 didn't store is attached, it is sent in place of your token: see ds9 claude status` };
  }
  if (attached.secrets.some(a => a.id === undefined)) {
    return `${box.name} has a secret attached that DS9 can't name. It may be a Claude sign-in, which would be sent in place of your token. ${USE_ANOTHER}`;
  }
  const rows = attached.secrets as { id: string; serviceType?: string }[];
  // The claude kit names the anthropic service when a Claude sign-in is attached: a check against what was parsed.
  const kitSays = attached.kitServices.includes(SERVICE);
  const kitWarning = { warning: `${box.name}'s claude kit says a Claude sign-in is attached, but DS9 found none among its attached secrets. If one DS9 didn't store is attached, it is sent in place of your token: see ds9 claude status` };
  // An attached secret with no service type may be a Claude sign-in: the account's list says.
  if (!rows.some(a => a.serviceType === SERVICE || a.serviceType === undefined)) return kitSays ? kitWarning : await plainSandbox(deps, token, () => api.secrets());
  let all: CloudSecret[];
  try { all = await api.secrets(); } catch (e) {
    return { warning: `${box.name} has a Claude sign-in attached, and listing the Docker cloud account's secrets to tell whether DS9 stored it failed (${said(e, token)}). If DS9 didn't store it, it is sent in place of your token: see ds9 claude status` };
  }
  const known = new Map(all.map(s => [s.id, s]));
  const unknown = rows.filter(a => a.serviceType === undefined && !known.has(a.id));
  if (unknown.length > 0) {
    return `${box.name} has a secret attached that this account doesn't list (${unknown.map(a => a.id).join(", ")}). It may be a Claude sign-in, which would be sent in place of your token. ${USE_ANOTHER}`;
  }
  const signIns = rows.filter(a => (a.serviceType ?? known.get(a.id)?.serviceType) === SERVICE);
  const stored = ours(all);
  const sbx = sbxOne(all);
  const others = signIns.filter(a => a.id !== stored?.id && a.id !== sbx?.id);
  const named = others.filter(a => known.has(a.id));
  if (named.length > 0) {
    return `${box.name} has a Claude sign-in DS9 didn't store attached (${named.map(a => known.get(a.id)!.displayName || a.id).join(", ")}), and it would be sent in place of your token. ${USE_ANOTHER}`;
  }
  // Such as DS9's own from before a ds9 claude rm and store: the account gave the new one another id.
  if (others.length > 0) {
    return `${box.name} has a Claude sign-in attached that this account no longer lists (${others.map(a => a.id).join(", ")}), and it would be sent in place of your token. ${USE_ANOTHER}`;
  }
  if (signIns.length === 0) return kitSays ? kitWarning : await plainSandbox(deps, token, async () => all);
  // sbx's own: the cloud never attaches it beside DS9's, so it is the one sent.
  if (sbx !== undefined && signIns.some(a => a.id === sbx.id)) return { use: "sbx" };
  if (token === undefined) return undefined;
  if (stored === undefined) return undefined; // not reached: with none stored, each attached sign-in is another's
  const record = readRecord(deps.home);
  if (record === undefined) {
    return `${box.name} has the Claude sign-in ${CLAUDE_SECRET} attached, but this laptop has no record that DS9 stored it from your token. Store it again: ds9 claude store`;
  }
  const stale = staleness(record, token, stored);
  if (stale === "another token") {
    return `the Claude sign-in DS9 stored in the Docker cloud account was made from another token, so it would be sent in place of yours. Store the token you have now: ds9 claude store`;
  }
  if (stale === "changed") {
    return `the Claude sign-in DS9 stored in the Docker cloud account changed after this laptop stored it: another laptop of this account may have stored its own token, which would be sent in place of yours. Store yours again: ds9 claude store`;
  }
  return undefined;
}

// A sandbox with no Claude sign-in attached runs with the token. DS9's stored sign-in doesn't reach it, but cloud T3
// threads use that one, so a stale one is said. Asked only when this laptop has a record; a list that fails says nothing.
async function plainSandbox(deps: SignInDeps, token: string | undefined, list: () => Promise<CloudSecret[]>): Promise<{ warning: string } | undefined> {
  const record = readRecord(deps.home);
  if (record === undefined || token === undefined) return undefined;
  let stored: CloudSecret | undefined;
  try { stored = ours(await list()); } catch { return undefined; }
  const stale = stored === undefined ? undefined : staleness(record, token, stored);
  if (stale === "another token") {
    return { warning: "this run uses your token, but the Claude sign-in DS9 stored in the Docker cloud account was made from another token, so cloud T3 threads won't run on yours. Store yours: ds9 claude store" };
  }
  if (stale === "changed") {
    return { warning: "this run uses your token, but the Claude sign-in DS9 stored in the Docker cloud account changed after this laptop stored it, so cloud T3 threads may not run on yours. Store yours again: ds9 claude store" };
  }
  return undefined;
}

export function claudeSignIns(deps: SignInDeps): ClaudeSignIns {
  const now = deps.now ?? (() => new Date());
  const cloud = (): CloudApi => {
    if (deps.api === undefined) {
      throw new Ds9Error("claude", `the cloud isn't set up: DS9 stores the Claude sign-in in the Docker cloud account, and needs the Docker token for it (see ${usageDoc("the-docker-token")})`);
    }
    return deps.api;
  };
  const list = async (api: CloudApi, token?: string): Promise<CloudSecret[]> => {
    try { return await api.secrets(); } catch (e) {
      throw new Ds9Error("claude", `listing the Docker account's secrets failed: ${said(e, token)}`);
    }
  };

  return {
    async store(token) {
      if (token === "") throw new Ds9Error("claude", "the Claude token is empty");
      const api = cloud();
      const all = await list(api, token);
      // Another Claude sign-in in the account, such as sbx's own login, is no reason to stop: DS9 attaches one at
      // create, never two, and the cloud refuses a sandbox with both (docs/spikes.md, "The secrets a cloud sandbox has
      // attached"). sbx's is said in the report, and any other is named.
      const others = foreign(all).map(s => s.displayName);
      const sbx = sbxOne(all) !== undefined;
      const at = now();
      const input = claudeSecret(token, at);
      const existing = ours(all);
      let saved: CloudSecret;
      try { saved = await api.saveSecret(input, existing?.id); } catch (e) {
        throw new Ds9Error("claude", `storing the Claude sign-in failed: ${said(e, token)}`);
      }
      const storedAt = at.toISOString();
      try { writeRecord(deps.home, token, storedAt, input.oauth.expiresAt, saved.updatedAt); } catch (e) {
        throw new Ds9Error("claude", `the Claude sign-in is stored, but the record in ${deps.home} could not be written (${said(e, token)}), so ds9 agent will refuse to run in the cloud. Fix the folder and run ds9 claude store again`);
      }
      return { secret: CLAUDE_SECRET, replaced: existing !== undefined, storedAt, expiresAt: input.oauth.expiresAt, laptop: "environment", others, sbx };
    },

    async status(token) {
      const record = readRecord(deps.home);
      let cloudState: SignInStatus["cloud"];
      if (deps.api === undefined) cloudState = { none: "no Docker token" };
      else {
        try {
          const all = claudeOnes(await deps.api.secrets());
          const stored = ours(all);
          const known = stored?.updatedAt !== undefined && record?.secretUpdatedAt !== undefined;
          cloudState = {
            names: all.map(s => s.displayName), ds9: stored !== undefined, sbx: sbxOne(all) !== undefined, others: foreign(all).map(s => s.displayName),
            ...(known ? { fromHere: !changedSince(record!, stored!) } : {}),
          };
        } catch (e) { cloudState = { error: said(e, token) }; }
      }
      let laptop: SignInStatus["laptop"];
      try {
        const names = await sbxSignIns(deps.runner);
        laptop = { way: names.length > 0 ? "sbx" : "environment", sbxSignIn: names.length > 0, names };
      } catch (e) { laptop = { way: "environment", sbxSignIn: false, names: [], error: said(e, token) }; }
      return {
        cloud: cloudState,
        ...(record === undefined ? {} : { record: { storedAt: record.storedAt, expiresAt: record.expiresAt } }),
        token: token === undefined || record === undefined ? "none" : matches(record, token) ? "matches" : "differs",
        laptop,
      };
    },

    async remove() {
      const api = cloud();
      const mine = claudeOnes(await list(api)).filter(s => s.displayName === CLAUDE_SECRET);
      for (const s of mine) {
        try { await api.removeSecret(s.id); } catch (e) {
          throw new Ds9Error("claude", `removing ${CLAUDE_SECRET} failed: ${said(e)}`);
        }
      }
      const had = readRecord(deps.home) !== undefined;
      rmSync(join(deps.home, RECORD_FILE), { force: true });
      return { removed: mine.map(s => s.displayName), record: had };
    },
  };
}
