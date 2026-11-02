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

`ds9` is `bin/ds9` in the ds9 repo. If `ds9` isn't on your PATH, run it by
its full path.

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

   It prints progress lines on stderr, then
   `{host, sbx_name, side, url, environmentId, projectId, repo, branch}` on
   stdout. It takes one to a few minutes (about 1.5 locally).

   A local create refuses when the laptop already has as many workers as it
   allows. Tell the user, who can choose `--cloud` or stop a worker
   (`ds9 stop <host>`). Don't choose for them, and don't remove anything to
   make room.

   If it fails partway, the error names the worker's host. Run the same
   command again with `--host <host>` to finish that worker.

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

   Its result has `remoteChild: {environmentId, threadId}`: that's the
   worker thread. Keep both; reading or following up on the thread needs
   both. Some T3 tools (`t3_thread_read`, `t3_thread_send`, `t3_thread_list`)
   may be deferred: load them with ToolSearch before the first call.

   On a transport error (such as `ECONNRESET`), call `t3_thread_list` and
   look for a thread in the worker's project before you try again. The failed
   call may have created nothing, or a thread you would duplicate.
3. Follow the result through the task notification, as for any delegated
   child: it arrives by itself, so end your turn rather than poll. Then
   check it (below).

Several workers can run in parallel, as with subagents: one `ds9 create` and
one `delegate_task` each.

## Checking a result

A completion means the worker's turn ended. It does not mean the task is
done. A notification can be an interim message, and it can arrive before the
final run has finished. After one, read the worker thread with
`t3_thread_read`, passing the `environmentId` and `threadId` from
`remoteChild`:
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

A stopped worker (one the sweep stopped for idling, say) comes back with
`ds9 start <host>`. Its threads keep their history. It waits until the worker
is reachable again, then prints `{host, sbx_name, side, url}` with `--json`.
If it says tailscaled needs a login, run the `ds9 create <repo> --host <host>`
it names.

## Afterwards

- Remove the worker when its work has landed: `ds9 rm <host>`. It backs up
  first (pushes the branch, with a WIP commit for uncommitted work), and its
  output says what the backup did ("backup: nothing to push" for a worker
  with no new work). If the backup fails, it refuses. Report why and leave the worker alone. Never use
  `--force` unless the user says to lose the unsaved work.
- Keep the worker while follow-ups on the same task are likely.
- Move it when the user says they're stepping away, or when the work will
  outlast the laptop being awake:

  ```fish
  ds9 move <host> --to cloud --json
  ```

  Then read the thread (see above). `ds9 stop <host>` stops a worker and keeps
  its disk. `ds9 sweep` stops idle workers and removes old stopped ones,
  backing each up first and skipping any whose backup fails. If its hourly
  job is installed, it already runs on its own; by hand, use it only with
  `--dry-run` or when asked.

## Telling Dylan

- What's running and where: `ds9 ls` (or `ds9 ls --json`). Give host, side,
  repo and branch, task, and status.
- To open a worker directly, run `ds9 pair <host>`, without `--json`. It
  prints the https pairing URL, an app link and a QR code of the URL. Post
  the QR code block and the https URL, as printed, only in Dylan's own
  thread. Leave out the app link: it doesn't open the app from a phone.
- The pairing URL is a credential. Never put it anywhere else: not in a task
  prompt, a commit, a PR, a file, or a log. It's single use and expires in
  10 minutes; if it has expired, run `ds9 pair` again for a new one.

## Never

- Invent a workflow. Follow the user's or the project's.
- Assume Workbook. Say "the board".
- Put a secret in a task prompt.
- Remove a worker whose backup failed.
