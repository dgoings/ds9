<p align="center">
  <img src="docs/assets/ds9-logo.png" alt="DS9 logo: a pixel-art space station" width="320">
</p>

# DS9

DS9 runs coding agents in Docker sandboxes (`sbx`), on the laptop or in
Docker's cloud. `ds9` is a TypeScript command line and library (`bin/ds9`,
Node 26). Every command works from a terminal and takes `--json` for agents.

A sandbox gets a clone of a repo or a copy of a folder, and a network that
is open or limited to the hosts you list. A headless agent runs in it,
Claude or Codex, and you read the result later. A sandbox can move between the laptop and
the cloud with its work and its sessions. A sandbox made with `--t3`, on the laptop or in
the cloud, runs T3 Code, linked to the T3 Code on the laptop, so you can
watch it from there or from a phone. An hourly sweep stops and removes what is idle or done.

## Install

On a Mac with Homebrew:

```fish
brew install dgoings/tap/ds9
brew install docker/tap/sbx
ds9 setup
```

`ds9 setup` signs you in and checks your accounts. You need a Docker account
that can use Docker Sandboxes, and a Claude subscription, a ChatGPT plan with
Codex, or both. Setup asks which agents you use, and which one you prefer.
The agent in a sandbox signs in through `sbx`. Setup asks for that, or run it
yourself:

```fish
ds9 login claude
ds9 login claude --cloud
ds9 login codex
ds9 login codex --cloud
```

The whole setup, step by step, is in [docs/setup.md](docs/setup.md).

To run from a checkout instead, you need Node 26, `sbx` and `gh`:

```fish
git clone https://github.com/dgoings/ds9.git ~/source/ds9
cd ~/source/ds9
npm install
fish_add_path ~/source/ds9/bin
ds9 ls
```

Then `ds9 setup` checks what DS9 needs and walks you through what is missing.

## Examples

Each command that makes a sandbox names its agent: `--agent claude` or
`--agent codex`. There is no default.

Run one command in a throwaway sandbox:

```fish
ds9 run --agent claude -- npm test
```

Make a sandbox with a clone, and run Codex in it:

```fish
ds9 create --agent codex --repo octocat/Hello-World
ds9 agent ds9-hello-world-k3x9q "Fix the failing test and open a pull request" --detach
```

Move it to the cloud before the laptop closes:

```fish
ds9 move ds9-hello-world-k3x9q --to cloud
```

Make a sandbox that shows up in T3 Code, and pair a phone with it:

```fish
ds9 create --agent claude --t3 --repo octocat/Hello-World
ds9 pair ds9-hello-world-p2m7d
```

`ds9 pair` pairs over plain http on the tailnet. On an iPhone or iPad, use
`ds9 pair <box> --https`.

Every command, flag and output: [docs/usage.md](docs/usage.md).

## Layout

- `bin/ds9` and `src/`: the command line and the library.
- `kits/base`, `kits/t3` and `kits/tailnet`: the sandbox kits (GitHub egress
  and the Git identity; the T3 server; `tailscaled` and Tailscale Serve).
- `.ds9/`: this repo's own project file and kits (the `workbook` CLI, and
  Node 26 for running the tests in a sandbox).
- `skills/ds9-subagents/`: the skill that tells an agent thread (Claude or
  Codex) when and how to use a sandbox, and which agent to put in it.
- `docs/spikes.md`: what was tried and what it showed.
  `docs/superpowers/specs/`: the design.

Tests: `npm test`. In a fresh sandbox: `npm run test:sandbox`, or
`npm run test:sandbox -- --cloud` to run it in the cloud. Against
the real services: `npm run test:live`, on the laptop, since it needs `sbx`.

## License

DS9 is [Fair Source](https://fsl.software), under the Functional Source
License, version 1.1, MIT future license (`FSL-1.1-MIT`; see `LICENSE`).
Use it for anything except a product or service that competes with DS9,
including at work and on client projects. Each release becomes MIT two
years after it comes out.
