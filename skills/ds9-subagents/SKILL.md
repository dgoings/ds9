---
name: ds9-subagents
description: Use when a task should run in a DS9 sandbox instead of an ordinary subagent - it needs the project's own environment or isolation from the laptop, it must keep going while the laptop sleeps or is closed, or Dylan asks for a sandbox, the cloud or ds9. Also use when a DS9 sandbox or agent run already exists and needs checking, moving, resuming or removing.
---

# DS9 sandboxes with a Claude agent

DS9 makes a sandbox on the laptop or in the cloud and runs a headless Claude agent in it.
The command is `ds9t`. Its output and its errors write it as `ds9`: type `ds9t` each time.
Add `--json` to every command. It prints one line of JSON. A failure prints `{"ok":false,"error":{"step":...,"message":...}}` and exits with a code other than 0.

## When to use it

- The task needs the project's environment, or must not touch the laptop.
- The task must go on while the laptop sleeps or is closed.
- Dylan asks for it to run in a sandbox.

Otherwise use an ordinary subagent. A sandbox takes time to make, and a cloud one costs money.

## Where the sandbox goes

- The laptop will stay on until the task ends: create it on the laptop.
- The laptop will sleep or close before the task ends, or you can't tell: create it with `--cloud`.

A laptop sandbox stops by itself about 30 seconds after nothing is attached to it.
A process on the laptop keeps a laptop run going. When the laptop sleeps, or that process dies, the run stops and reads `lost`.
A cloud run goes on with the laptop closed.

## The lifecycle

`--cloud` says the sandbox is in the cloud. Give it to `agent`, `agent status`, `agent attach`, `start`, `stop`, `rm`, `exec`, `net` and `serve` for a cloud sandbox, and leave it out for a laptop sandbox.
`create` takes `--cloud` to make the sandbox in the cloud. `move` takes `--to cloud` or `--to local`, and no `--cloud`. `ls` and `sweep` take neither.
Below, `[--cloud]` means: add it for a cloud sandbox.

1. **Create one sandbox for the task.**
   `ds9t create --repo owner/name --json` on the laptop.
   `ds9t create --cloud --repo owner/name --secret github --json` in the cloud.
   Use `--upload <dir>` in place of `--repo` for a local folder that is not on GitHub.
   An uploaded folder has no Git, so the agent can't commit or push, and `rm` refuses it (see "Cleaning up").
   Keep `name` from the output (`{"name":"ds9-name-k3x9q","where":"cloud",...}`). That is `<box>` below.
   Leave out `--name`. DS9 makes a free name that starts with `ds9-`, and the sweep and the cloud listing only see such names.
   If Dylan wants a name, it is `ds9-`, then lowercase letters, digits and `-`, at most 39 characters.
   In the cloud, `--secret github` lets the agent push and lets `rm` back up the work. A secret can only be given at create.
   Add no other flags unless Dylan or the task asks for them.
2. **Start the agent, detached.**
   `ds9t agent <box> "<task text>" --detach [--cloud] --json`.
   Keep `run` from the output: `{"run":"20261128t101500z-a1b2","box":"<box>","where":"cloud"}`.
   Add `--model <model>` only when Dylan or the task names a model.
   Add `--ttl <hours>h` only for a cloud run expected to take more than 8 hours.
   Pick it as the expected time plus a margin: a run of about 11 hours gets `--ttl 13h`. Never more than `24h`.
   Pass no `--permission-mode`. The default lets the agent work without asking.
3. **Get the session id.** `ds9t agent status <box> <run> [--cloud] --json` reads `{"run":...,"state":"running","sessionId":"..."}`.
   Keep `sessionId`. It is how a stopped run goes on later. It appears a few seconds after the start.
4. **Do other work.** Read `agent status` again only when there is a reason: Dylan asks, or you need the result to go on.
   When the state is `exited`, `result` holds the agent's final answer, and `isError` says whether it failed.
   `ds9t agent attach <box> <run> [--cloud]` follows a run until it ends. Use it only when you must wait for the result now.
5. **Tell Dylan where it is.** If he asked to hear when it is done, or the laptop will close, tell him the sandbox name, the run id,
   and the one command that reads the result: `ds9t agent status <box> <run> [--cloud] --json`.
   Say that a cloud run goes on with the laptop closed. There is no notification when it ends.
   Read the status when he is back or asks.
6. **Clean up** when the work has landed (see below).

`ds9t ls --json` lists every sandbox on both sides, with `status` and, for the cloud, `expiresAt`.

## The Claude token

`ds9t agent` finds the token by itself: from `CLAUDE_CODE_OAUTH_TOKEN`, else from the keychain item `ds9-claude-token`.
If it says there is no Claude token, stop and tell Dylan. He runs `claude setup-token` and stores it.
If it says sbx has a stored Claude sign-in, stop and tell Dylan. Never run an `sbx` command yourself.
Never put a token in a command, a flag, a file or the task text. `--secret` is not for the Claude token.

## The task text

Fill in this recipe. The agent sees nothing but this text and the checkout in `/home/agent/workspace`.

```
<What to do, in one or two sentences. Name the files, commands or issue.>
Run each long command (tests, builds, installs) in the foreground with a timeout,
for example `timeout 30m npm test`. Never start one in the background and wait for it.
<If the work changes files:> Commit on a new branch named ds9/<short-name> and push it.
Open a pull request with gh. If gh can't, say so in your final answer.
<If it changes no files, as in "run the tests and report", in place of the two lines above:> Change no files.
<For an uploaded folder, in place of the branch lines:> Change no files, or put everything you made in your final answer.
End with your final answer: what you did, the results, the branch, and the pull request link if there is one.
Never end by saying you are waiting for something.
```

Pick each timeout from how long the command is expected to take, plus a margin. `30m` is only an example.
The agent's last message is the `result`. A run that ends on "waiting for the tests" has no answer.
Never put a secret in the task text.

## What a run's state means

| State | Meaning | What to do |
|---|---|---|
| `running` | The agent is working. | Nothing. Check later. |
| `exited`, `isError` false | It finished. `result` is its answer. | Read `result`, report it, clean up. |
| `exited`, `isError` true | It failed. `result` or `error` says why. | Report it. Resume with a fix if the cause is clear. |
| `lost` | The sandbox stopped or moved while the run went on. The work so far is in the sandbox. | Resume the session. With no `sessionId`, and no other run `running`, start the task again in the same sandbox. |

To resume: `ds9t agent <box> --resume <sessionId> "<what to do next>" --detach [--cloud] --json`.
Say what to do next, for example "Go on with the task. You were stopped partway."
Before you start a task again, read `agent status` for a run that is still `running`, so the task never runs twice.
Use one sandbox per task. Reuse a sandbox only for a follow-up on the same task, with `--resume <sessionId>`.

## The laptop will close

Known before the start: create with `--cloud`, as in step 1.
Already running on the laptop: move it, then resume each stopped agent run.

1. `ds9t move <box> --to cloud --json`. It takes about a minute. It stops the runs in the sandbox.
2. The output lists them under `interrupted`: `[{"run":"20261128t101500z-a1b2","kind":"agent","sessionId":"..."}]`.
3. For each agent run: `ds9t agent <box> --cloud --resume <sessionId> "Go on with the task. You were stopped by a move." --detach --json`.
4. Keep the new `run` id. The sandbox keeps its name in the cloud.

Move before the laptop closes. If it closed first, the run reads `lost`: move the sandbox, then resume the session the same way.
A laptop run that reads `lost`, when the laptop will close again before the run ends: move the sandbox to the cloud first, and resume there.

## A long cloud run

The cloud stops a sandbox at its time limit. At the start of each run, `ds9t agent` makes the limit at least 8 hours away, or `--ttl` away.
`create` gives a cloud sandbox a limit of 8 hours, or `--ttl`. At the limit it is stopped, not removed: its files and its run records stay.
`agent status` on a stopped cloud sandbox fails and says to start it. `ds9t start <box> --cloud --json` brings it back, and then `agent status` can be read.
The limit can't be more than 24 hours. A run that needs longer is stopped at the limit.
Start the sandbox, as above. The run now reads `lost`: resume the session.

## Cleaning up

When the work has landed (pushed, pull request open, or result reported): `ds9t rm <box> [--cloud] --json`.
It pushes unsaved work to a branch first. `backedUp` lists what it pushed.
If that push fails, it removes nothing and says why. Report the message to Dylan and leave the sandbox.
Remove the sandbox whether the task passed or failed, once you have its result.
An uploaded folder can't be backed up, so `rm` refuses it. After you read the result, ask Dylan whether the files in the sandbox can go.
On his yes, `ds9t rm <box> --force [--cloud] --json`. Otherwise leave it: he copies out what he needs first.

## Never

- Never poll `agent status` in a loop. It burns your context and the result comes no sooner.
- Never pass `--force` to `rm` unless Dylan says the work can be lost. It skips the backup.
- Never remove a sandbox, or run `ds9t sweep`, to make room. Other sandboxes hold other work.
  Remove another sandbox only when Dylan names it, with `ds9t rm <name> [--cloud] --json`, which backs up first.
  If he asks to clear space without naming any, show him `ds9t ls --json` or `ds9t sweep --dry-run --json`, and let him choose.
- Never run `ds9t sweep` without `--dry-run` unless Dylan asks.
- Never put a token or secret in a command or the task text.
- Never run an `sbx` command. Tell Dylan what the error says.
- Never invent a workflow, flag or command the project doesn't have. Run `ds9t` with no arguments for the usage.

## Example

Dylan: "Fix the failing date test in acme/shop and open a PR."
The laptop stays on, so the sandbox goes on the laptop.

```
ds9t create --repo acme/shop --json
  -> {"name":"ds9-shop-p2m7d","where":"local",...}
ds9t agent ds9-shop-p2m7d "Fix the failing test in test/date.test.ts. Run each long command in the foreground with a timeout, for example timeout 20m npm test. Commit on a new branch named ds9/fix-date-test and push it. Open a pull request with gh. If gh can't, say so in your final answer. End with your final answer: what you changed, the test results, the branch, and the pull request link if there is one. Never end by saying you are waiting for something." --detach --json
  -> {"run":"20261128t101500z-a1b2","box":"ds9-shop-p2m7d","where":"local"}
ds9t agent status ds9-shop-p2m7d 20261128t101500z-a1b2 --json
  -> {"run":"20261128t101500z-a1b2","state":"running","sessionId":"5f0c..."}
```

Twenty minutes later Dylan says: "I'm leaving now."

```
ds9t move ds9-shop-p2m7d --to cloud --json
  -> {"name":"ds9-shop-p2m7d","to":"cloud","interrupted":[{"run":"20261128t101500z-a1b2","kind":"agent","sessionId":"5f0c..."}],...}
ds9t agent ds9-shop-p2m7d --cloud --resume 5f0c... "Go on with the task. You were stopped by a move." --detach --json
  -> {"run":"20261128t104100z-c3d4","box":"ds9-shop-p2m7d","where":"cloud"}
```

Later, `ds9t agent status ds9-shop-p2m7d 20261128t104100z-c3d4 --cloud --json` reads `exited`. Its `result` has the branch, and the pull request link when there is one.
Report it to Dylan, then `ds9t rm ds9-shop-p2m7d --cloud --json`.
