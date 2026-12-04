// The agents a DS9 sandbox can run, one entry each. A sandbox runs the one it was made for (docs/superpowers/specs/
// 2026-12-04-ds9-codex-design.md). A third agent is one more entry here; the type checker then names the other places
// that need one, such as its runner in src/agent.ts.
export const AGENTS = ["claude", "codex"] as const;
export type Agent = (typeof AGENTS)[number];

export interface AgentFacts {
  title: string;      // the agent's name in a sentence
  base: string;       // sbx's kit for it: `sbx create <base>` on the laptop, the SDK's bundled kit of that name in the cloud
  service: string;    // the credential service of sbx's sign-in for it
  sbxSecret: string;  // that sign-in in the Docker cloud account, by its name in the Docker API
  modelVar: string;   // the environment variable with the model ds9 agent gives it when there is no --model
}

export const AGENT: Record<Agent, AgentFacts> = {
  claude: { title: "Claude", base: "claude", service: "anthropic", sbxSecret: "docker-sbx:anthropic", modelVar: "DS9_CLAUDE_MODEL" },
  codex: { title: "Codex", base: "codex", service: "openai", sbxSecret: "docker-sbx:openai", modelVar: "DS9_CODEX_MODEL" },
};

export const isAgent = (x: unknown): x is Agent => typeof x === "string" && (AGENTS as readonly string[]).includes(x);

// A sandbox's agent from its record. A sandbox with none was made before DS9 recorded it, when every one ran Claude.
// Undefined when the record names an agent DS9 doesn't know.
export const agentOf = (info: { agent?: Agent; agentNamed?: string }): Agent | undefined =>
  info.agent ?? (info.agentNamed === undefined ? "claude" : undefined);
// The agent as a person reads it in a listing: the one DS9 knows, else what the record says.
export const agentShown = (info: { agent?: Agent; agentNamed?: string }): string => agentOf(info) ?? info.agentNamed ?? "-";
// What a sandbox whose agent DS9 doesn't know is refused with.
export const unknownAgent = (info: { name: string; agentNamed?: string }): string =>
  `DS9 can't tell which agent ${info.name} runs: its record says ${JSON.stringify(info.agentNamed ?? "")}. Use a sandbox this DS9 made, or a newer DS9`;

// DS9's own record of a sandbox's agent, in the sandbox. A move from the cloud writes it into a sandbox the cloud keeps
// no agent for (an older DS9 made it), which sbx then gives the agent "shell". Listings read it only for "shell"
// (docs/spikes.md, "Codex 2: the agent across a move").
export const AGENT_RECORD = "/home/agent/.ds9/agent";
export const SHELL = "shell";
// The agent a record names, from `cat` of it; undefined for none or one DS9 doesn't know.
export const recordedAgent = (r: { exitCode: number; stdout: string }): Agent | undefined => {
  const named = r.stdout.trim();
  return r.exitCode === 0 && isAgent(named) ? named : undefined;
};

// The command that makes sbx's sign-in for the agent on that side (src/cli/login.ts).
export const loginCommand = (agent: Agent, cloud = false): string => `ds9 login ${agent}${cloud ? " --cloud" : ""}`;

// What a command that makes a sandbox says when it is given no agent, or one DS9 doesn't know. `preferred`: the one
// ds9 setup recorded, named as a hint and never used in its place.
export function agentChoice(preferred?: string): string {
  const choices = AGENTS.map(a => `--agent ${a}`).join(" or ");
  return `give the sandbox's agent: ${choices}${isAgent(preferred) ? ` (your preferred agent is ${preferred})` : ""}`;
}
