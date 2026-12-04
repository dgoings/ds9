// The Claude sign-ins a sandbox can use, which are sbx's and only sbx's. Docker's proxy adds a stored sign-in that
// reaches the sandbox to each request to Claude, so the sandbox never holds it. DS9 holds no Claude token, and passes
// none to a sandbox, an agent run or a T3 server.
//
// On the laptop: the one `sbx secret ls --service anthropic` lists, which reaches every laptop sandbox. In the cloud: the
// one `sbx --cloud secret set anthropic --oauth` stores, which the Docker API names docker-sbx:anthropic and which
// reaches a sandbox only when attached at create (docs/spikes.md, "sbx's own Claude login"). A cloud create attaches it
// when the account has it (src/core.ts). ds9 claude login makes both (src/cli/login.ts).
//
// Any other Claude sign-in attached to a cloud sandbox, DS9's old ds9-claude among them, would be used in place of
// sbx's, so an agent run there is refused.
import type { Attached, CloudApi, CloudSecret } from "./cloud/api.ts";
import { NoClaudeSignIn, isSandboxGone } from "./errors.ts";
import type { Runner } from "./proc.ts";
import { LOGIN, LOGIN_CLOUD, OLD_CLAUDE_SECRET, SBX_CLAUDE_SECRET } from "./claude.ts";
import type { ClaudeSignIns, SignInStatus, Where } from "./types.ts";

export type { ClaudeSignIns, SignInStatus };
export { OLD_CLAUDE_SECRET, SBX_CLAUDE_SECRET };

export interface SignInDeps { api?: CloudApi; runner: Runner }
const SERVICE = "anthropic";

const claudeOnes = (all: CloudSecret[]): CloudSecret[] => all.filter(s => s.serviceType === SERVICE);
const sbxOne = (all: CloudSecret[]): CloudSecret | undefined => claudeOnes(all).find(s => s.displayName === SBX_CLAUDE_SECRET);
// The account's Claude sign-ins that aren't sbx's.
const foreign = (all: CloudSecret[]): CloudSecret[] => claudeOnes(all).filter(s => s.displayName !== SBX_CLAUDE_SECRET);

// An error's words, with any token-shaped text taken out. The cause is never kept: it may hold the request.
function said(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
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

// A cloud sandbox made with no sbx sign-in attached never gets one: only a new one does.
export const NO_CLOUD_SIGN_IN = (name: string): string =>
  `no Claude sign-in: ${name} has none from sbx attached. A cloud sandbox gets sbx's sign-in when it is made, so run ${LOGIN_CLOUD} if you haven't, then make a new sandbox`;
export const NO_LAPTOP_SIGN_IN = `no Claude sign-in: sbx has none on this laptop. Run: ${LOGIN}`;
const USE_ANOTHER = "Use a cloud sandbox made without it";

// Why Claude in this sandbox has no sign-in DS9 lets it use, or undefined when it has sbx's. On the laptop sbx's stored
// one reaches every sandbox. In the cloud only a sign-in attached to the sandbox reaches it, not one only stored in the
// account (docs/spikes.md, "The secrets a cloud sandbox has attached"), so the check reads the sandbox's attached
// secrets: sbx's own is used; any other Claude sign-in, or a secret it can't name that may be one, is refused; and what
// can't be read is refused too, since sbx's is the only one there is.
export async function signInProblem(deps: SignInDeps, where: Where, box: { name: string; id: string }): Promise<string | undefined> {
  if (where === "local") {
    let names: string[];
    try { names = await sbxSignIns(deps.runner); } catch (e) {
      return `DS9 couldn't check sbx for a Claude sign-in on this laptop: ${said(e)}`;
    }
    return names.length > 0 ? undefined : NO_LAPTOP_SIGN_IN;
  }
  const api = deps.api;
  if (api === undefined) return `DS9 can't check which Claude sign-in ${box.name} has attached: the cloud isn't set up here`;
  let attached: Attached;
  try { attached = await api.attachedSecrets(box.id); } catch (e) {
    // The id was looked up a moment ago. Gone now, the name may already be another sandbox's, with another sign-in.
    if (isSandboxGone(e)) return `${box.name} is gone, or was made again, since DS9 looked it up, so DS9 can't tell which Claude sign-in it has attached. Try again`;
    return `DS9 couldn't check which Claude sign-in ${box.name} has attached: ${said(e)}`;
  }
  if (attached.secrets.some(a => a.id === undefined)) {
    return `${box.name} has a secret attached that DS9 can't name. It may be a Claude sign-in sbx didn't store, which Claude would run on. ${USE_ANOTHER}`;
  }
  const rows = attached.secrets as { id: string; serviceType?: string }[];
  // The claude kit names the anthropic service when a Claude sign-in is attached: a check against what was parsed.
  const kitSays = attached.kitServices.includes(SERVICE);
  const kitProblem = `${box.name}'s claude kit says a Claude sign-in is attached, but DS9 found none among its attached secrets, so it can't tell whose it is. ${USE_ANOTHER}`;
  // An attached secret with no service type may be a Claude sign-in: the account's list says.
  if (!rows.some(a => a.serviceType === SERVICE || a.serviceType === undefined)) return kitSays ? kitProblem : NO_CLOUD_SIGN_IN(box.name);
  let all: CloudSecret[];
  try { all = await api.secrets(); } catch (e) {
    return `${box.name} has a Claude sign-in attached, and listing the Docker cloud account's secrets to tell whether it is sbx's failed: ${said(e)}`;
  }
  const known = new Map(all.map(s => [s.id, s]));
  const unknown = rows.filter(a => a.serviceType === undefined && !known.has(a.id));
  if (unknown.length > 0) {
    return `${box.name} has a secret attached that this account doesn't list (${unknown.map(a => a.id).join(", ")}). It may be a Claude sign-in sbx didn't store, which Claude would run on. ${USE_ANOTHER}`;
  }
  const signIns = rows.filter(a => (a.serviceType ?? known.get(a.id)?.serviceType) === SERVICE);
  const sbx = sbxOne(all);
  const others = signIns.filter(a => a.id !== sbx?.id);
  const named = others.filter(a => known.has(a.id));
  if (named.length > 0) {
    return `${box.name} has a Claude sign-in sbx didn't store attached (${named.map(a => known.get(a.id)!.displayName || a.id).join(", ")}), which Claude would run on. ${USE_ANOTHER}`;
  }
  if (others.length > 0) {
    return `${box.name} has a Claude sign-in attached that this account no longer lists (${others.map(a => a.id).join(", ")}), which Claude would run on. ${USE_ANOTHER}`;
  }
  if (signIns.length === 0) return kitSays ? kitProblem : NO_CLOUD_SIGN_IN(box.name);
  return undefined;
}

// What ds9 agent asks before a run: throws NoClaudeSignIn with the reason when there is no sign-in it may use.
export async function signInCheck(deps: SignInDeps, where: Where, box: { name: string; id: string }): Promise<void> {
  const problem = await signInProblem(deps, where, box);
  if (problem !== undefined) throw new NoClaudeSignIn(problem);
}

export function claudeSignIns(deps: SignInDeps): ClaudeSignIns {
  return {
    problem: (where, box) => signInProblem(deps, where, box),

    async status() {
      let cloud: SignInStatus["cloud"];
      if (deps.api === undefined) cloud = { none: "no Docker token" };
      else {
        try {
          const all = await deps.api.secrets();
          const others = foreign(all).map(s => s.displayName);
          cloud = { sbx: sbxOne(all) !== undefined, others, old: others.includes(OLD_CLAUDE_SECRET) };
        } catch (e) { cloud = { error: said(e) }; }
      }
      let laptop: SignInStatus["laptop"];
      try { laptop = { names: await sbxSignIns(deps.runner) }; } catch (e) { laptop = { error: said(e) }; }
      return { laptop, cloud };
    },
  };
}
