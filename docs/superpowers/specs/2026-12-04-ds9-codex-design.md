# Codex as a second agent

Approved by Dylan on 2026-12-04, with `ds9 login <agent>` as the sign-in command. The facts come from the spike in
docs/spikes.md, "Codex as a second agent (2026-12-04)".

## Why

DS9 was built for Claude only. Some of the people Dylan shares it with, and
Dylan himself, want to run Codex (OpenAI) the same way: in a sandbox on the
laptop or in the cloud, started from their own coding agent, moved before the
lid closes, and watched from T3.

The spike found that Codex fits DS9's shape. sbx ships a `codex` kit on both
sides. sbx stores a ChatGPT sign-in the way it stores Claude's, and a sandbox
sees only a placeholder. `codex exec --json` gives a one-shot run with a
session id, and `codex exec resume` keeps the context. `ds9 move` already
moves a Codex sandbox whole. T3 runs Codex threads.

## Goals

- Every sandbox DS9 makes runs one named agent: `claude` or `codex`.
- `ds9 agent`, resume, moves and T3 threads work for a Codex sandbox as they
  do for a Claude one.
- `ds9 setup` signs a user in for the agents they use, and installs the skill
  where their agent reads it.
- The docs, the site and the skill say "Claude or Codex".

## Non-goals

- Other agents sbx offers (copilot, cursor, opencode and the rest). The design
  leaves room for them but builds two.
- Both agents in one sandbox. The cloud allows both sign-ins on one sandbox,
  but a sandbox runs the agent it was made for.
- API keys. Both agents sign in through sbx's OAuth sign-ins only, as Claude
  does today.

## Decided by Dylan

- There is no default agent. Every call that makes a sandbox names its agent.
- The installed skill can name the user's preferred agent, and `ds9 setup`
  offers that choice. The preference helps the calling agent pick; DS9's
  commands never fall back to it.
- DS9 records the agent on the sandbox.

## Design

### The agent on the sandbox

- `--agent claude|codex` is required on every command that makes a sandbox:
  `ds9 create`, `ds9 run` and `ds9 kit build`. Without it, the command fails
  with a usage error that names the two choices and, when setup recorded one,
  the user's preferred agent.
- The agent picks the base: sbx's `claude` or `codex` kit on the laptop, and
  Docker's bundled kit of that name in the cloud. Kits and layers are built on
  that base. A template made for one agent is refused for the other.
- DS9 records it. On the laptop sbx already keeps it in the sandbox's spec. In
  the cloud DS9 adds the label `ds9-agent` next to `ds9`. A cloud sandbox made
  before this has no label; it was made for Claude, and DS9 reads it so.
- `ds9 ls` gets an AGENT column, and `--json` an `agent` field.

### Sign-in

- One command for both: `ds9 login claude|codex [--cloud]`, and
  `ds9 login status`, which lists each agent's sign-in on each side. They
  replace `ds9 claude login` and `ds9 claude status`.
- Codex on the laptop: DS9 opens Codex in a throwaway sandbox. sbx asks
  "Sign in to ChatGPT now?", prints a link, and finishes the sign-in when the
  browser comes back to `localhost:1455`. DS9 removes the sandbox. In the
  cloud: `sbx --cloud secret set openai --oauth`, the same flow.
- A cloud create attaches the sign-in of its agent only: `docker-sbx:anthropic`
  or `docker-sbx:openai`. A run checks that sign-in, and refuses one sbx didn't
  store, as it does for Claude today.
- DS9 strips a host `OPENAI_API_KEY` from what it runs, as it strips
  `CLAUDE_CODE_OAUTH_TOKEN`, so sbx can't fall back to it.

### Agent runs

- `ds9 agent` reads the sandbox's agent and runs it. For Codex:
  `codex exec --json --dangerously-bypass-approvals-and-sandbox`, with
  `-m <model>` for `--model` and `-c model_reasoning_effort=<e>` for
  `--effort`. `--resume <id>` becomes `codex exec resume <id>`.
- The run reads Codex's events: `thread.started` for the session id, the last
  `agent_message` for the result, and `turn.completed` or `turn.failed` for
  the outcome. `--json` and the run records look the same for both agents,
  with an `agent` field.
- `--permission-mode` is Claude's. With Codex it is a usage error: the
  sandbox is the boundary, so Codex always runs with its own checks off.
- A Codex run records its model, and a resume passes it on. The laptop and
  cloud kits ship different Codex versions with different default models.

### Moves

- Codex keeps its sessions in `~/.codex`, which a move carries whole. No carry
  step is needed. The moved sandbox takes `docker-sbx:openai` from the
  account.
- The move report's resume lines and warnings follow the agent. The warning
  that a moved sandbox may take `ds9-claude` goes: the spike's move didn't.

### T3 threads

- The sandbox's T3 server starts threads with the sandbox's provider:
  `claude` or `codex`, with the model and effort options of that provider.
- The T3 kit builds on either base, on the laptop and in a cloud template.
  Its warnings name the agent's sign-in.

### Setup, the skill and docs

- `ds9 setup` asks which agents the user will use: Claude, Codex or both. It
  signs in for each on the laptop, and in the cloud when the Docker step is in
  place. With both, it asks which one is preferred. It records the answer in
  `~/.ds9/config.json`.
- The skill is written for either agent. Setup installs it to
  `~/.claude/skills` for Claude and `~/.agents/skills` for Codex, and writes
  the preferred agent into the installed copy. A user who changes their mind
  runs setup again.
- The docs, README, site and skill say "Claude or Codex" and show
  `--agent` in every example.

## Stories

1. **The agent on the sandbox, sign-in and runs.** `--agent` and its record,
   the bases, `ds9 ls`, `ds9 login`, the cloud sign-in attach, the run check,
   the Codex runner with resume and model, and the `OPENAI_API_KEY` strip.
   Live: a Codex run and a resume on both sides.
2. **T3 and moves.** The thread provider, the T3 kit on the Codex base on
   both sides, the move report by agent, and a move back from the cloud.
   Live: a T3 Codex thread in the cloud, and a Codex move each way.
3. **Setup, skill and docs.** The agent choice and preference in setup, the
   OpenAI sign-ins, the skill for either agent and its two install places, and
   the docs, README and site.

Story 1 goes first. 2 and 3 can then run in parallel.

## Still to find out while building

- Whether `docker-sbx:openai` keeps renewing itself over days, as Claude's
  did. Story 1's live checks note its update time.
- The T3 kit's start hook in a cloud template built on the Codex base.
