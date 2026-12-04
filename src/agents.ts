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
}

export const AGENT: Record<Agent, AgentFacts> = {
  claude: { title: "Claude", base: "claude", service: "anthropic", sbxSecret: "docker-sbx:anthropic" },
  codex: { title: "Codex", base: "codex", service: "openai", sbxSecret: "docker-sbx:openai" },
};

export const isAgent = (x: unknown): x is Agent => typeof x === "string" && (AGENTS as readonly string[]).includes(x);

// A sandbox's agent from its record. A sandbox with none was made before DS9 recorded it, when every one ran Claude.
export const agentOf = (info: { agent?: Agent }): Agent => info.agent ?? "claude";

// The command that makes sbx's sign-in for the agent on that side (src/cli/login.ts).
export const loginCommand = (agent: Agent, cloud = false): string => `ds9 login ${agent}${cloud ? " --cloud" : ""}`;

// What a command that makes a sandbox says when it is given no agent, or one DS9 doesn't know. `preferred`: the one
// ds9 setup recorded, named as a hint and never used in its place.
export function agentChoice(preferred?: string): string {
  const choices = AGENTS.map(a => `--agent ${a}`).join(" or ");
  return `give the sandbox's agent: ${choices}${isAgent(preferred) ? ` (your preferred agent is ${preferred})` : ""}`;
}
