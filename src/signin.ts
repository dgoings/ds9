// The sign-ins an agent can use, which are sbx's and only sbx's: Claude's (service anthropic) and Codex's ChatGPT one
// (service openai). Docker's proxy adds a stored sign-in that reaches the sandbox to each request to the agent's service,
// so the sandbox never holds it. DS9 holds no agent token, and passes none to a sandbox, an agent run or a T3 server.
//
// On the laptop: the one `sbx secret ls --service <service>` lists, which reaches every laptop sandbox. In the cloud: the
// one `sbx --cloud secret set <service> --oauth` stores, which the Docker API names docker-sbx:anthropic or
// docker-sbx:openai and which reaches a sandbox only when attached at create (docs/spikes.md, "sbx's own Claude login",
// and "Codex as a second agent", 3). A cloud create attaches its agent's when the account has it (src/core.ts).
// ds9 login makes them (src/cli/login.ts).
//
// Any other sign-in for the agent's service attached to a cloud sandbox, DS9's old ds9-claude among them, would be used
// in place of sbx's, so an agent run there is refused.
import type { Attached, CloudApi, CloudSecret } from "./cloud/api.ts";
import { NoSignIn, isSandboxGone } from "./errors.ts";
import type { Runner } from "./proc.ts";
import { OLD_CLAUDE_SECRET, SBX_CLAUDE_SECRET } from "./claude.ts";
import { AGENT, AGENTS, loginCommand, type Agent } from "./agents.ts";
import type { AgentSignIns, SignIns, SignInStatus, Where } from "./types.ts";

export type { AgentSignIns, SignIns, SignInStatus };
export { OLD_CLAUDE_SECRET, SBX_CLAUDE_SECRET };

export interface SignInDeps { api?: CloudApi; runner: Runner }

const ofService = (all: CloudSecret[], agent: Agent): CloudSecret[] => all.filter(s => s.serviceType === AGENT[agent].service);
const sbxOne = (all: CloudSecret[], agent: Agent): CloudSecret | undefined => ofService(all, agent).find(s => s.displayName === AGENT[agent].sbxSecret);
// The account's sign-ins for the agent's service that aren't sbx's.
const foreign = (all: CloudSecret[], agent: Agent): CloudSecret[] => ofService(all, agent).filter(s => s.displayName !== AGENT[agent].sbxSecret);

// An error's words, with any token-shaped text taken out. The cause is never kept: it may hold the request.
function said(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[token]").replace(/sk-[A-Za-z0-9_-]{20,}/g, "[token]").replace(/eyJ[A-Za-z0-9_-]{20,}(\.[A-Za-z0-9_-]+)*/g, "[token]");
}

// The names of the agent's sign-ins sbx stores on the laptop, or in the cloud, one per line of
// `sbx [--cloud] secret ls --service <service> -q` (docs/spikes.md, C4). Throws, with sbx's words, when it can't list
// them, also when sbx takes longer than LIST_MS.
const LIST_MS = 30_000;
export async function sbxSignIns(runner: Runner, agent: Agent, cloud = false): Promise<string[]> {
  const r = await runner(["sbx", ...(cloud ? ["--cloud"] : []), "secret", "ls", "--service", AGENT[agent].service, "-q"], { timeoutMs: LIST_MS });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `sbx secret ls exited ${r.code}`);
  return r.stdout.split("\n").map(l => l.trim()).filter(l => l !== "");
}

// A cloud sandbox made with no sbx sign-in attached never gets one: only a new one does.
export const NO_CLOUD_SIGN_IN = (agent: Agent, name: string): string =>
  `no ${AGENT[agent].title} sign-in: ${name} has none from sbx attached. A cloud sandbox gets sbx's sign-in when it is made, so run ${loginCommand(agent, true)} if you haven't, then make a new sandbox`;
export const NO_LAPTOP_SIGN_IN = (agent: Agent): string => `no ${AGENT[agent].title} sign-in: sbx has none on this laptop. Run: ${loginCommand(agent)}`;
const USE_ANOTHER = "Use a cloud sandbox made without it";

// Why the agent in this sandbox has no sign-in DS9 lets it use, or undefined when it has sbx's. On the laptop sbx's
// stored one reaches every sandbox. In the cloud only a sign-in attached to the sandbox reaches it, not one only stored
// in the account (docs/spikes.md, "The secrets a cloud sandbox has attached"), so the check reads the sandbox's attached
// secrets: sbx's own is used; any other sign-in for the agent's service, or a secret it can't name that may be one, is
// refused; and what can't be read is refused too, since sbx's is the only one there is.
export async function signInProblem(deps: SignInDeps, agent: Agent, where: Where, box: { name: string; id: string }): Promise<string | undefined> {
  const { title, service } = AGENT[agent];
  if (where === "local") {
    let names: string[];
    try { names = await sbxSignIns(deps.runner, agent); } catch (e) {
      return `DS9 couldn't check sbx for a ${title} sign-in on this laptop: ${said(e)}`;
    }
    return names.length > 0 ? undefined : NO_LAPTOP_SIGN_IN(agent);
  }
  const api = deps.api;
  if (api === undefined) return `DS9 can't check which ${title} sign-in ${box.name} has attached: the cloud isn't set up here`;
  let attached: Attached;
  try { attached = await api.attachedSecrets(box.id); } catch (e) {
    // The id was looked up a moment ago. Gone now, the name may already be another sandbox's, with another sign-in.
    if (isSandboxGone(e)) return `${box.name} is gone, or was made again, since DS9 looked it up, so DS9 can't tell which ${title} sign-in it has attached. Try again`;
    return `DS9 couldn't check which ${title} sign-in ${box.name} has attached: ${said(e)}`;
  }
  const wouldRun = `which ${title} would run on`;
  if (attached.secrets.some(a => a.id === undefined)) {
    return `${box.name} has a secret attached that DS9 can't name. It may be a ${title} sign-in sbx didn't store, ${wouldRun}. ${USE_ANOTHER}`;
  }
  const rows = attached.secrets as { id: string; serviceType?: string }[];
  // The agent's kit names its credential service when a sign-in for it is attached: a check against what was parsed.
  const kitSays = attached.kitServices.includes(service);
  const kitProblem = `${box.name}'s ${AGENT[agent].base} kit says a ${title} sign-in is attached, but DS9 found none among its attached secrets, so it can't tell whose it is. ${USE_ANOTHER}`;
  // An attached secret with no service type may be a sign-in for the agent: the account's list says.
  if (!rows.some(a => a.serviceType === service || a.serviceType === undefined)) return kitSays ? kitProblem : NO_CLOUD_SIGN_IN(agent, box.name);
  let all: CloudSecret[];
  try { all = await api.secrets(); } catch (e) {
    return `${box.name} has a ${title} sign-in attached, and listing the Docker cloud account's secrets to tell whether it is sbx's failed: ${said(e)}`;
  }
  const known = new Map(all.map(s => [s.id, s]));
  const unknown = rows.filter(a => a.serviceType === undefined && !known.has(a.id));
  if (unknown.length > 0) {
    return `${box.name} has a secret attached that this account doesn't list (${unknown.map(a => a.id).join(", ")}). It may be a ${title} sign-in sbx didn't store, ${wouldRun}. ${USE_ANOTHER}`;
  }
  const signIns = rows.filter(a => (a.serviceType ?? known.get(a.id)?.serviceType) === service);
  const sbx = sbxOne(all, agent);
  const others = signIns.filter(a => a.id !== sbx?.id);
  const named = others.filter(a => known.has(a.id));
  if (named.length > 0) {
    return `${box.name} has a ${title} sign-in sbx didn't store attached (${named.map(a => known.get(a.id)!.displayName || a.id).join(", ")}), ${wouldRun}. ${USE_ANOTHER}`;
  }
  if (others.length > 0) {
    return `${box.name} has a ${title} sign-in attached that this account no longer lists (${others.map(a => a.id).join(", ")}), ${wouldRun}. ${USE_ANOTHER}`;
  }
  if (signIns.length === 0) return kitSays ? kitProblem : NO_CLOUD_SIGN_IN(agent, box.name);
  return undefined;
}

// What ds9 agent asks before a run: throws NoSignIn with the reason when there is no sign-in it may use.
export async function signInCheck(deps: SignInDeps, agent: Agent, where: Where, box: { name: string; id: string }): Promise<void> {
  const problem = await signInProblem(deps, agent, where, box);
  if (problem !== undefined) throw new NoSignIn(agent, problem);
}

export function signIns(deps: SignInDeps): SignIns {
  return {
    problem: (agent, where, box) => signInProblem(deps, agent, where, box),

    // The account's secrets are listed once, for every agent.
    async status() {
      let all: CloudSecret[] | { error: string } | undefined;
      if (deps.api !== undefined) {
        try { all = await deps.api.secrets(); } catch (e) { all = { error: said(e) }; }
      }
      const out = {} as SignInStatus;
      for (const agent of AGENTS) {
        let cloud: AgentSignIns["cloud"];
        if (all === undefined) cloud = { none: "no Docker token" };
        else if ("error" in all) cloud = { error: all.error };
        else {
          const others = foreign(all, agent).map(s => s.displayName);
          cloud = { sbx: sbxOne(all, agent) !== undefined, others, ...(agent === "claude" ? { old: others.includes(OLD_CLAUDE_SECRET) } : {}) };
        }
        let laptop: AgentSignIns["laptop"];
        try { laptop = { names: await sbxSignIns(deps.runner, agent) }; } catch (e) { laptop = { error: said(e) }; }
        out[agent] = { laptop, cloud };
      }
      return out;
    },
  };
}
