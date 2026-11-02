---
name: ds9-subagents
description: Use when a task should run as a subagent in a Docker sandbox (ds9), local or cloud, alone or several in parallel; to check what is running or what a sandbox worker did; to move workers to cloud when the user is leaving or the laptop will sleep; to open a worker directly; or to remove finished ones. Not for work that ordinary subagents or the current checkout can do.
---

<!--
Install on the hub, so orchestrator threads there can use it. From the ds9
repo, in fish:

    ln -s (pwd)/skills/ds9-subagents ~/.claude/skills/ds9-subagents
-->

# DS9 subagents

`ds9` runs a subagent in a Docker sandbox (sbx) that is linked to this
machine's T3 Code. You use it the way you use any subagent: give it a task,
get the result back. DS9 adds the sandbox. It does not add a workflow. Follow
the user's instructions, the project's skills, or whatever workflow they
name. When a task comes from a board, call it "the board".

## When to use a sandbox subagent

Use one when:
- the work needs the project's environment or isolation;
- it should keep running if the laptop sleeps;
- the user asked for one.

Otherwise ordinary subagents are fine.

## Running one

1. Create the worker. Local is the default; add `--cloud` when the work should
   outlive the laptop being awake, or the user asks for cloud.

   ```fish
   ds9 create <owner/repo> [--cloud] [--task-id <id> --task-title <title>] --json
   ```

   It prints `{host, sbx_name, side, url, environmentId, projectId, repo,
   branch}`. It takes from one to a few minutes. It refuses at capacity: tell
   the user, and don't remove anything to make room. If it fails partway,
   run it again with `--host <host>` to finish the same worker.

   Use one worker per task. Reuse a worker only for follow-ups on the same
   task.
2. Delegate with `delegate_task`. Set `target.environmentId` and
   `target.projectId` from that JSON. Choose `target.provider` and
   `target.model` as you would for any subagent. Write the task as you would
   for any subagent, plus this, because the worker's turn can end before its
   task does:
   - run long commands in the foreground, with a timeout;
   - end only with the final answer, never with "waiting for …".

   Never put a secret in the task. The worker has its own credentials.

   On a transport error (such as `ECONNRESET`), call `t3_thread_list` and
   look for a thread in the worker's project before you try again. The failed
   call may have created nothing, or a thread you would duplicate.
3. Follow the result through the task notification, as for any delegated
   child. Then check it (below).

Several workers can run in parallel, as with subagents: one `ds9 create` and
one `delegate_task` each.

## Checking a result

A completion means the worker's turn ended. It does not mean the task is
done. A notification can be an interim message, and it can arrive before the
final run has finished. After one, read the worker thread with
`t3_thread_read`:
- `activeRunId` must be null;
- the last assistant message must be a final answer, not an interim one such
  as "waiting for the background task".

If it isn't done, read again later. Don't start a second delegation on a
thread that is still running.

To follow up, use `t3_thread_send` to the same thread. It starts a new run in
the same checkout and branch. No notification arrives, so read the thread for
the reply.

## When a worker is stopped or moved mid-task

The delegation's status goes stale: it stays "running". T3 can't see that the
worker stopped or moved. Read the thread, and use `ds9 ls` for the worker's
real state.

After a restart or a `ds9 move`, T3 usually restarts the interrupted turn
itself. The worker sees it was interrupted and carries on. After a move,
ds9 also sends a resume message, and the worker gives that its own short
reply. The delegation then completes normally. So read the thread before you
re-delegate. Re-delegate only if the thread failed: start a new delegation to
the same worker, and put the task and what was done so far in it.

## Afterwards

- Remove the worker when its work has landed: `ds9 rm <host>`. It backs up
  first (pushes the branch, with a WIP commit for uncommitted work). If the
  backup fails, it refuses. Report why and leave the worker alone. Never use
  `--force` unless the user says to lose the unsaved work.
- Keep the worker while follow-ups on the same task are likely.
- Move it when the user says they're stepping away, or when the work will
  outlast the laptop being awake:

  ```fish
  ds9 move <host> --to cloud --json
  ```

  Then read the thread (see above). `ds9 stop <host>` stops a worker and keeps
  its disk. `ds9 sweep` stops idle workers and removes finished ones; the
  hourly job already runs it, so use it by hand only with `--dry-run` or when
  asked.

## Telling Dylan

- What's running and where: `ds9 ls` (or `ds9 ls --json`). Give host, side,
  repo and branch, task, and status.
- To open a worker directly, run `ds9 pair <host> --json`. It prints
  `{url, appLink}`. The `url` is a credential. Post it as a QR code plus the
  https URL, only in Dylan's own thread, and never anywhere else: not in a
  task prompt, a commit, a PR, or a log. If a link has expired, run it again
  for a new one.

## Never

- Invent a workflow. Follow the user's or the project's.
- Assume Workbook. Say "the board".
- Put a secret in a task prompt.
- Remove a worker whose backup failed.
