# Sharing DS9: a Homebrew package, `ds9 setup`, and a website

Approved by Dylan on 2026-12-04, in conversation.

## Why

Dylan wants to share DS9 with a few developers he picks. Some will use plain
DS9: Claude agents in sandboxes on their laptop or in the cloud, with backups,
moves and sweeps. Some will also use the tailnet and T3 layers. Each person
brings their own Docker account, Claude token and, for the layers, their own
tailnet. Nobody shares Dylan's.

Success: a developer finds the site from a link Dylan sends, understands what
DS9 is for in a minute, runs `brew install dgoings/tap/ds9` and `ds9 setup`,
and has an agent running in a sandbox without asking Dylan anything.

## Goals

- `brew install dgoings/tap/ds9` installs a working `ds9`, like workbook.
- `ds9 setup` walks a new person through their accounts and checks them.
- The `ds9-subagents` skill is written for any user and installed by setup.
- A short website on Particles: what DS9 is, graphics of the workflows, and a
  step-by-step setup walkthrough.
- A tag in `dgoings/ds9` publishes a release and updates the formula.

## Non-goals

- Linux and Windows. DS9 uses the macOS keychain.
- Publishing the kits to Docker Hub, and the laptop-free cloud calls.
- A public launch. The site is shared by Particles links.

## Anti-goals

- A setup that needs Dylan's help, or any of his accounts.
- Docs that mention Dylan's tailnet, laptop or accounts.

## Decided

- **The repo is public** (Dylan made it so on 2026-12-04). The history was
  checked first: no real tokens. The tailnet name `tail8957d0` (already in
  certificate logs), the host name `ao-laptop` and two tailnet IPs are in it;
  left as they are.
- **Packaging (approach 1 of 3: public repo, like workbook).** The others
  were a private repo with collaborators, where each person sets
  `HOMEBREW_GITHUB_API_TOKEN` and the formula needs a custom download, and
  tarballs on the Particles site, which brew can't download behind a share
  link. Both added a failing setup step for no gain once the repo could be
  public.
- **The formula** lives in `dgoings/homebrew-tap` as `Formula/ds9.rb`. It
  depends on Homebrew's `node` (26). It installs one release tarball into
  `libexec`, with the source, `kits/`, `skills/`, `bin/` and production
  `node_modules` (`@docker/sandboxes` is plain JS, so one tarball serves arm64
  and Intel), and links `bin/ds9`. Nothing is compiled. `sbx` is a cask and a
  formula can't depend on one, so the caveats say `brew install
  docker/tap/sbx` and `ds9 setup`.
- **`ds9 setup`** is interactive and safe to run again. It checks `sbx` is
  installed and signed in, stores the Docker token and the Claude token in the
  keychain (the items `ds9-docker-username`, `ds9-docker-pat`,
  `ds9-claude-token`), and installs the skill into `~/.claude/skills`. `ds9
  setup --tailnet` adds the Tailscale OAuth client and prints the tailnet
  policy to apply. `ds9 setup --t3` checks T3. Run again, it reports what is in
  place and what is missing. Secrets are read without echo, never printed.
- **The skill** says "you" for the user, not "Dylan". Dylan's own rules in it
  become general advice.
- **Releases** copy workbook's GitHub Actions in a smaller form. Pushing a tag
  `v*` tests, builds the tarball, makes a GitHub release and updates the
  formula with the `HOMEBREW_TAP_TOKEN` secret. The first release is `v0.1.0`.
- **The site** lives in `site/` in this repo and is deployed with `particles
  deploy`.

## Left to the builder

- How `ds9 setup` asks for each value, and its exact wording.
- Whether `ds9 sweep install` points at Homebrew's stable path
  (`$(brew --prefix)/bin/ds9`) rather than the versioned Cellar path. It must
  survive an upgrade.
- The site's visual design, its graphics, and its copy, within the goals
  above. It should show three workflows: an agent in a sandbox started from
  Claude Code; a laptop sandbox moved to the cloud before the lid closes; and,
  with the layers, a thread watched from T3 on a phone.
