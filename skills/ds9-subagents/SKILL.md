---
name: ds9-subagents
description: Use when a task should run in a DS9 sandbox instead of an ordinary subagent - it needs the project's own environment or isolation from the laptop, it must keep going while the laptop sleeps or is closed, or the user asks for a sandbox, the cloud, ds9, or a sandbox they can watch from T3 or a phone. Also use when a DS9 sandbox or agent run already exists and needs checking, moving, resuming or removing.
---

# DS9 sandboxes with a Claude or Codex agent

DS9 makes a sandbox on the laptop or in the cloud and runs an agent in it, Claude or Codex, in one of two ways:

- **A T3 thread**, when you are a T3 thread and the user wants to watch the work. They see each step live and can write in the thread. See "Work the user watches: a T3 thread".
- **A headless agent** (`ds9 agent`), when you are not a T3 thread, or nobody watches. See "The lifecycle".

The command is `ds9`. If it is missing or says something isn't set up, tell the user to run `ds9 setup`. Never run it yourself.
Add `--json` to every command. It prints one line of JSON. A failure prints `{"ok":false,"error":{"step":...,"message":...}}` and exits with a code other than 0.

## Which agent

Every sandbox runs one agent: Claude or Codex. You name it when you make the sandbox, with `--agent claude` or `--agent codex`. There is no default: a create without `--agent` fails.
No preferred agent is written here: `ds9 setup` writes it into the copies it installs. Read `preferredAgent` from `~/.ds9/config.json` (`$DS9_HOME/config.json` when `DS9_HOME` is set). If there is none, ask the user: Claude or Codex. <!-- ds9:preferred-agent -->
Use the agent the user names for the task. Otherwise use the preferred one. DS9 never picks one for you.
Below, `<agent>` is that agent: `claude` or `codex`.
A sandbox keeps its agent. `ds9 agent`, a resume and a move use the one it was made with, and `ds9 ls --json` shows it as `agent`.

## When to use it

- The task needs the project's environment, or must not touch the laptop.
- The task must go on while the laptop sleeps or is closed.
- The user asks for it to run in a sandbox, or to watch it in T3.

Otherwise use an ordinary subagent. A sandbox takes time to make, and a cloud one costs money.

## Where the sandbox goes

- The laptop will stay on until the task ends: create it on the laptop.
- The laptop will sleep or close before the task ends, or you can't tell: create it with `--cloud`.

A laptop sandbox stops by itself about 30 seconds after nothing is attached to it.
A process on the laptop keeps a laptop run going. When the laptop sleeps, or that process dies, the run stops and reads `lost`.
A cloud run goes on with the laptop closed.

## The lifecycle

This is the headless agent, `ds9 agent`. For work the user watches from a T3 thread, see "Work the user watches: a T3 thread"; the parts on where the sandbox goes, the task text and cleaning up hold for both.

`--cloud` says the sandbox is in the cloud. Give it to `agent`, `agent status`, `agent attach`, `start`, `stop`, `rm`, `exec`, `runs`, `logs`, `kill`, `net`, `serve`, `link` and `pair` for a cloud sandbox, and leave it out for a laptop sandbox.
`--local` names the copy on the laptop, for when both sides have a sandbox of that name, as an error from `move` or `sweep` may say.
`create` takes `--cloud` to make the sandbox in the cloud. `move` takes `--to cloud` or `--to local`, and no `--cloud`. `ls` and `sweep` take neither.
Below, `[--cloud]` means: add it for a cloud sandbox.

1. **Create one sandbox for the task.**
   `ds9 create --agent <agent> --repo owner/name --json` on the laptop.
   `ds9 create --agent <agent> --cloud --repo owner/name --secret github --json` in the cloud.
   Use `--upload <dir>` in place of `--repo` for a local folder that is not on GitHub.
   An uploaded folder has no Git, so the agent can't commit or push, and `rm` refuses it (see "Cleaning up").
   Keep `name` from the output (`{"name":"ds9-name-k3x9q","where":"cloud",...}`). That is `<box>` below.
   Leave out `--name`. DS9 makes a free name that starts with `ds9-`, and the sweep and the cloud listing only see such names.
   If the user wants a name, it is `ds9-`, then lowercase letters, digits and `-`, at most 39 characters: a letter or digit right after `ds9-`, and no `-` at the end.
   In the cloud, `--secret github` lets the agent push and lets `rm` back up the work. A sandbox made in the cloud can only be given a secret at create.
   The secret must be in the Docker cloud account first. If `create` says there is no secret named github, stop and tell the user to run:
   `gh auth token | sbx --cloud secret set github`. Never run it yourself.
   Add no other flags unless the user or the task asks for them.
2. **Start the agent, detached.**
   `ds9 agent <box> "<task text>" --detach [--cloud] --json`.
   Keep `run` from the output: `{"run":"20261128t101500z-a1b2","box":"<box>","where":"cloud"}`.
   Add `--model <model>` only when the user or the task names a model. It must be one of the sandbox's agent's models.
   Add `--ttl <hours>h` only for a cloud run expected to take more than 8 hours.
   Pick it as the expected time plus a margin: a run of about 11 hours gets `--ttl 13h`. Never more than `24h`.
   Pass no `--permission-mode`. The default lets the agent work without asking. It is Claude's only: with Codex it is an error.
3. **Get the session id.** `ds9 agent status <box> <run> [--cloud] --json` reads `{"run":...,"state":"running","sessionId":"..."}`.
   Keep `sessionId`. It is how a stopped run goes on later. It appears a few seconds after the start.
4. **Do other work.** Read `agent status` again only when the user asks, or you need the result to go on.
   When the state is `exited`, `result` holds the agent's final answer, and `isError` says whether it failed.
   `ds9 agent attach <box> <run> [--cloud]` follows a run until it ends. Use it only when you must wait for the result now.
5. **Tell the user where it is.** If they asked to hear when it is done, or the laptop will close, tell them the sandbox name, the run id,
   and the one command that reads the result: `ds9 agent status <box> <run> [--cloud] --json`.
   Say that a cloud run goes on with the laptop closed. There is no notification when it ends.
   Read it when they are back or ask.
6. **Clean up** when the work has landed (see below).

`ds9 ls --json` lists every sandbox on both sides, with `status` and, for the cloud, `expiresAt`.

## Work the user watches: a T3 thread

Use this when you run in a T3 thread (you have `delegate_task`) and the user wants to watch the work, or says T3.

1. **Create the sandbox with `--t3`.**
   On the laptop: `ds9 create --agent <agent> --t3 --repo owner/name --json`.
   For work that must outlast the laptop: `ds9 create --agent <agent> --cloud --t3 --secret github --repo owner/name --json`. The first cloud build takes about 90 s.
   Keep `name`, `environmentId`, `projectId`, `provider` and `model` from the output. If an id is missing, run `ds9 link <box> [--cloud] --json`: it prints them all.
   With no `--repo` or `--upload` there is no project, and no thread can start. Always give one.
   If the create warns that threads can't sign in, stop and tell the user what it says.
2. **Start the work with `delegate_task`.** `target: {environmentId, projectId, providerInstanceId, model}`, and the task text from "The task text", with its line for a T3 thread.
   `providerInstanceId` is `provider` from the create's output: `claudeAgent` or `codex`. Without it the thread takes your own provider, which may not be the sandbox's agent.
   Always name the model: the sandbox's project has no default. Use the one the user or the task names. Else use `model` from the create's output (or from `ds9 link <box> [--cloud] --json`): `claude-opus-5-5` in a Claude sandbox, and in a Codex sandbox the model Codex there runs by default, such as `gpt-6.2-sol`.
   Pass no `runtimeMode`. The thread runs in yours.
   Keep `remoteChild.threadId` from the result. `childThreadId` is null for a thread in a sandbox. `t3_thread_read` takes that id with the `environmentId`.
3. **Tell the user where it is**, in one short message: the sandbox name, that the thread is the sub-agent card in this thread (its link opens the sandbox's thread, where they can watch and write), and whether it is on the laptop or in the cloud.
   The laptop's T3 sidebar doesn't list the sandbox's thread. The card is the way in.
   A laptop sandbox stops when the laptop sleeps. A cloud one goes on with the laptop closed.
4. **Wait for the completion notification.** Don't poll.
   A question in the agent's last message ends its turn, and the completion comes.
   A question card (`AskUserQuestion`) sends no completion: its run stays active until someone answers.
   Your `delegate_task` still reads `running`, with `hasPendingQuestion` false. So "No completion comes" below is how you find one.
5. **Check before you trust a status:**
   - After a completion, read the thread: `t3_thread_read` with the `environmentId` and the thread id.
     It is finished only when no run is active, `pendingRequestCount` is 0, and the last assistant message is a final answer.
   - **The thread asks something.** The last assistant message is a question, or `pendingRequestCount` is above 0.
     Read a question card with `t3_pending_request`: `list` (with the thread id and `environmentId`) gives its `requestId`, and `read` shows it.
     If the task text or the user's request settles it, answer: for a card, `respond` with the `requestId` and `answers` keyed by the question text, such as `{"Force-push?": "No"}`; for a question in a message, `t3_thread_send`. Then wait for the completion.
     Otherwise quote the question to the user, with the card, and answer with what they say. Don't start another thread.
   - **The thread waits for an approval.** `t3_pending_request` can't approve one. Tell the user, with the card: they approve it in the sandbox's thread.
   - After a transport error (such as `ECONNRESET`) from `delegate_task`, look for a thread it may have started: `t3_thread_list` on that environment and project.
     Start another only if there is none.
   - After a stop or a move of the sandbox, don't trust the delegation's status. Read the thread.
     If the thread failed after a move, start a new thread there with the task and what was already done.
   - A follow-up goes to the same thread: `t3_thread_send`, then wait for its completion and read the thread.
   - **No completion comes.** When the user comes back or asks, read the thread with `t3_thread_read`, and run `ds9 ls --json`.
     A question or an approval: as above. A laptop sandbox stops when the laptop sleeps, and its run with it.
     If the sandbox stopped or the thread failed, tell the user, and offer a new thread: `ds9 start <box> [--cloud] --json`, then `delegate_task` with the task and what was already done.
6. **Report, then clean up.** Put the result in your own reply first: what was done, the results, the branch and the pull request link.
   Then read the thread once more. Turns the user wrote in the sandbox's thread, and the replies to them, live only in the sandbox.
   If there is a user message you didn't send after the final answer, or a run is active, keep the sandbox and ask the user whether it can go.
   Otherwise `ds9 rm <box> [--cloud] --json`, as in "Cleaning up". It removes the sandbox's T3 server and its copy of the thread, and unlinks it from T3.
   Your thread keeps the sub-agent card and your reply. DS9 keeps nothing else.

From a terminal, `ds9 thread <box> "<task text>" [--cloud] --json` starts a thread in a `--t3` sandbox and prints its `thread` and `link`.
`ds9 thread status <box> <thread> [--cloud] --json` reads it, and `ds9 thread send <box> <thread> "<message>" [--cloud] --json` sends a follow-up.
With `--wait`, a run that failed or waits for an answer still exits 0: `status` says which (`failed`, `waiting`).
Prefer `delegate_task` when you are a T3 thread: it gives the user the card and you the completion.

## A phone, and the T3 link

For a phone, run `ds9 pair <box>` and give the user the QR it prints, to scan. It pairs over plain http, which an Android phone takes; for an iPhone or iPad, use `ds9 pair <box> --https`. The phone keeps the environment until it is deleted by hand, so offer pairing only for a sandbox that lasts and must be reached with the laptop off, such as a cloud one. Otherwise point the user to the laptop's T3. When you remove a sandbox they paired, tell them to remove it in the phone's T3 app too. Never give them the URL or the app link: they hold a pairing token, and the app link does not open on a phone.
Never put the pairing output in a file, an issue or the task text. A pairing works once and expires in 10 minutes. Run `ds9 pair` again for another.
The link survives a stop, a start and a move. It expires after 30 days, and the hourly sweep renews it while the sandbox runs.
If T3 says the link has expired, start the sandbox and link it again: `ds9 start <box> [--cloud] --json`, then `ds9 link <box> [--cloud] --json`.
`ds9 rm` unlinks a T3 sandbox from T3 Code.

## The sign-in

`ds9 agent` and T3 threads sign in to the sandbox's agent by themselves, with sbx's sign-in for that agent on the sandbox's side: Claude's, or Codex's ChatGPT sign-in. DS9 uses no token or API key.
If `ds9 agent` says there is no sign-in, stop and tell the user to run the command it names: `ds9 login claude` or `ds9 login codex` for the laptop, with `--cloud` for the cloud. It asks the user to sign in, so never run it yourself, and never run an `sbx` command yourself. A cloud sandbox made before the cloud sign-in has none: make a new one after it.
`ds9 login status` shows each agent's sign-ins on each side. It changes nothing, so you may run it.
Never put a token in a command, a flag, a file or the task text. `--secret` is not for the agent's sign-in: DS9 attaches sbx's cloud sign-in for the sandbox's agent by itself.

## The task text

Fill in this recipe, for `ds9 agent` and for a T3 thread alike. The agent sees nothing but this text and the checkout in `/home/agent/workspace`.

```
<What to do, in one or two sentences. Name the files, commands or issue.>
Run each long command (tests, builds, installs) in the foreground with a timeout,
for example `timeout 30m npm test`. Never start one in the background and wait for it.
<If the work changes files:> Commit on a new branch named ds9/<short-name> and push it.
Open a pull request with gh. If gh can't, say so in your final answer.
<If it changes no files, as in "run the tests and report", in place of the two lines above:> Change no files.
<For an uploaded folder, in place of the branch lines:> Change no files, or put everything you made in your final answer.
<For a T3 thread:> Don't ask questions. Decide, and say what you decided in your final answer.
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

To resume: `ds9 agent <box> --resume <sessionId> "<what to do next>" --detach [--cloud] --json`.
Say what to do next, for example "Go on with the task. You were stopped partway."
Before you start a task again, read `agent status` for a run that is still `running`, so the task never runs twice.
Use one sandbox per task. Reuse a sandbox only for a follow-up on the same task, with `--resume <sessionId>`.

## The laptop will close

Known before the start: create with `--cloud` and `--secret github`, as in step 1. Do this whenever the task must push.
Already running on the laptop: move it, then resume each stopped agent run.
A sandbox moved to the cloud takes the Docker cloud account's GitHub secret. So the agent there can push and open a pull request.

1. `ds9 move <box> --to cloud --json`. It takes about a minute. It stops the runs in the sandbox.
2. The output lists them under `interrupted`: `[{"run":"20261128t101500z-a1b2","kind":"agent","sessionId":"..."}]`.
   Read `warnings` too. If one says the Docker cloud account has no GitHub secret, follow "No GitHub secret in the cloud" below.
3. For each agent run: `ds9 agent <box> --cloud --resume <sessionId> "Go on with the task. You were stopped by a move." --detach --json`.
   For each plain command (`"kind":"process"`), such as a dev server, start it again: `ds9 exec <box> --cloud --detach --json -- <the command>`.
   `ds9 runs <box> --cloud --json` lists the runs and their commands. `ds9 logs <box> <run> --cloud --json` reads one's output.
4. Keep the new `run` id. The sandbox keeps its name in the cloud.
5. When the run has exited, read its result with `--cloud` and clean up there: `ds9 rm <box> --cloud --json`. Nothing has to move back.
   To move it back for more work on the laptop: `ds9 move <box> --to local --json`. It backs up first, which pushes unsaved work to a branch.
   Give `--local` after a move back: if the move could not remove the cloud copy, a bare name would pick that one.

**No GitHub secret in the cloud.** Only when a warning from the move says so. The sandbox then can't push from the cloud.
Tell the user what the warning says, and that the pull request can't be opened until the laptop is back.
A secret stored now may not reach a sandbox already in the cloud, so follow this path anyway.
In step 3, end the resume text with:
"Commit your work on your branch, and do not push: this sandbox can't push."
When the laptop is back and the run has exited, move it back: `ds9 move <box> --to local --no-backup --json`.
The backup before that move would have to push from the cloud, and can't. `--no-backup` skips it: the files travel with the sandbox.
Then push from the laptop with a short follow-up run, using the `sessionId` from the last `agent status`:
`ds9 agent <box> --local --resume <sessionId> "Push your branch and open a pull request with gh. End with the pull request link." --detach --json`.
Or, if the work only needs saving, `ds9 rm <box> --local --json`, which pushes it to a branch first.

Move before the laptop closes. If it closed first, the run reads `lost`: move the sandbox, then resume the session the same way.
A laptop run that reads `lost`, when the laptop will close again before the run ends: move the sandbox to the cloud first, and resume there.

## A long cloud run

The cloud stops a sandbox at its time limit. At the start of each run, `ds9 agent` makes the limit at least 8 hours away, or `--ttl` away.
`create` gives a cloud sandbox a limit of 8 hours, or `--ttl`. At the limit it is stopped, not removed: its files and its run records stay.
`agent status` on a stopped cloud sandbox fails and says to start it. `ds9 start <box> --cloud --json` brings it back, and then `agent status` can be read.
The limit can't be more than 24 hours. A run that needs longer is stopped at the limit.
Start the sandbox, as above. The run now reads `lost`: resume the session.

## Cleaning up

When the work has landed (pushed, pull request open, or result reported): `ds9 rm <box> [--cloud] --json`.
It pushes unsaved work to a branch first. `backedUp` lists what it pushed.
If that push fails, it removes nothing and says why. Report the message to the user and leave the sandbox.
Remove the sandbox whether the task passed or failed, once you have its result.
An uploaded folder can't be backed up, so `rm` refuses it. After you read the result, ask the user whether the files in the sandbox can go.
On their yes, `ds9 rm <box> --force [--cloud] --json`. Otherwise leave it: they copy out what they need first.

## Never

- Never poll `agent status` in a loop. It burns your context and the result comes no sooner.
- Never pass `--force` to `rm` unless the user says the work can be lost. It skips the backup.
- Never remove a sandbox, or run `ds9 sweep`, to make room. Other sandboxes hold other work.
  Remove another sandbox only when the user names it, with `ds9 rm <name> [--cloud] --json`, which backs up first.
  If they ask to clear space without naming any, show them `ds9 ls --json` or `ds9 sweep --dry-run --json`, and let them choose.
- Never run `ds9 sweep` without `--dry-run` unless the user asks.
- Never put a token or secret in a command or the task text.
- Never run an `sbx` command. Tell the user what the error says.
- Never invent a workflow, flag or command the project doesn't have. Run `ds9` with no arguments for the usage.

## Example

The user: "Fix the failing date test in acme/shop and open a PR."
The laptop stays on, so the sandbox goes on the laptop. The user named no agent, and their preferred agent is Claude.

```
ds9 create --agent claude --repo acme/shop --json
  -> {"name":"ds9-shop-p2m7d","where":"local",...}
ds9 agent ds9-shop-p2m7d "Fix the failing test in test/date.test.ts. Run each long command in the foreground with a timeout, for example timeout 20m npm test. Commit on a new branch named ds9/fix-date-test and push it. Open a pull request with gh. If gh can't, say so in your final answer. End with your final answer: what you changed, the test results, the branch, and the pull request link if there is one. Never end by saying you are waiting for something." --detach --json
  -> {"run":"20261128t101500z-a1b2","box":"ds9-shop-p2m7d","where":"local"}
ds9 agent status ds9-shop-p2m7d 20261128t101500z-a1b2 --json
  -> {"run":"20261128t101500z-a1b2","state":"running","sessionId":"5f0c..."}
```

Later the user says: "I'm leaving now." The sandbox moves to the cloud. The move gives no warning about a GitHub secret, so the resumed agent can push from there.

```
ds9 move ds9-shop-p2m7d --to cloud --json
  -> {"name":"ds9-shop-p2m7d","to":"cloud",...,"interrupted":[{"run":"20261128t101500z-a1b2","kind":"agent","sessionId":"5f0c..."}],"warnings":[]}
ds9 agent ds9-shop-p2m7d --cloud --resume 5f0c... "Go on with the task. You were stopped by a move." --detach --json
  -> {"run":"20261128t104100z-c3d4","box":"ds9-shop-p2m7d","where":"cloud"}
```

Later, `ds9 agent status ds9-shop-p2m7d 20261128t104100z-c3d4 --cloud --json` reads `exited`. The agent pushed the branch and opened the pull request from the cloud, and its `result` has the link.
Report it to the user, then `ds9 rm ds9-shop-p2m7d --cloud --json`.
Had the user said "with Codex", the create would be `ds9 create --agent codex --repo acme/shop --json`, and every other command the same.

## Example: work the user watches

You are a T3 thread on the laptop. The user: "Fix the failing date test in acme/shop and open a PR. I want to watch it from T3." The laptop stays on. Their preferred agent is Claude.

```
ds9 create --agent claude --t3 --repo acme/shop --json
  -> {"name":"ds9-shop-q8w2r","where":"local",...,"environmentId":"0f24…","projectId":"3831…","provider":"claudeAgent","model":"claude-opus-5-5"}
delegate_task: target {environmentId "0f24…", projectId "3831…", providerInstanceId "claudeAgent", model "claude-opus-5-5"}, and the task text from the recipe
  -> running, remoteChild {environmentId "0f24…", threadId "mcp:launch:80b5…"}
```

Tell the user: "The work runs in sandbox ds9-shop-q8w2r on the laptop. It is the sub-agent card in this thread: open it to watch, or to write to the agent."
When the completion comes, read the thread with `t3_thread_read` (environment "0f24…", thread "mcp:launch:80b5…"). The last message is a final answer with the pull request link, no run is active, and `pendingRequestCount` is 0.
Reply to the user with the result and the link. Read the thread again: no message from the user after the answer, so `ds9 rm ds9-shop-q8w2r --json`.
