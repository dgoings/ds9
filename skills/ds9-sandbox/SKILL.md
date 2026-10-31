---
name: ds9-sandbox
description: Use when the user asks to spin up, start, or provision a sandbox (Docker sandbox, cloud sandbox, "ds9") to work on a repository with a starting prompt, or to tear one down. Creates the sandbox, links it to this T3 environment, posts one-tap pairing links for their devices, clones the project there through T3, and launches the first thread with their prompt.
---

# DS9 sandbox

Provisions an isolated sandbox (Docker Sandboxes, cloud by default) running
its own T3 Code server on the user's tailnet, then starts a thread there.
The user then opens that thread directly from desktop or phone.

Scripts live in `/Users/dylan.goings/source/ds9/scripts/`.

## Inputs

Get these from the request. Ask only for what's missing and can't be inferred:

- **Repository**: GitHub `owner/repo` (for example `dgoings/workbook`).
- **Starting prompt**: the first message for the sandbox thread, verbatim.
- Optional: sandbox **name** (lowercase, digits, hyphens), `--local`
  instead of cloud, a cloud **TTL** (default `4h`).

## 1. Provision (takes a few minutes)

Run in the background and wait for it; don't poll:

```bash
/Users/dylan.goings/source/ds9/scripts/provision.sh [--name NAME] [--local] [--ttl 4h]
```

Progress goes to stderr. On success stdout is JSON:

```json
{"name": "...", "mode": "cloud", "url": "https://NAME.<tailnet>.ts.net",
 "environmentId": "...",
 "pairing": [{"client": "desktop", "appLink": "t3code://pair?...", "pairingUrl": "https://.../pair#token=...", "ttl": "30m"},
             {"client": "phone", ...}]}
```

On failure, report the last `[provision ...] error:` line and stop. If the
sandbox was created, offer teardown (below) rather than leaving it running.

## 2. Post the pairing links right away

Before the project and thread steps, send the user one link per device, so
they can pair while you finish. For each entry in `pairing`, give both
forms, labelled by client:

- the **app link** (`t3code://…`): one tap on that device opens T3's pairing flow;
- the **pairing URL** (`https://…/pair#token=…`): paste into Add environment
  if the app link doesn't open.

Say they expire after the `ttl` shown. These are credentials for the
user's own devices: post them in this thread only, never anywhere else.
The laptop's own link (for agent work) is already done by the script.

## 3. Clone and register the project there

Use T3's tools with the `environmentId` from the JSON. Don't clone with
shell commands inside the sandbox; T3 registers the project as part of this.

1. `t3_project_clone` with `environmentId`, `repository: "owner/repo"`,
   `provider: "github"`, and `destinationPath: "/home/agent/<repo>"`.
2. `t3_project_create` with the same `environmentId`,
   `workspaceRoot: "/home/agent/<repo>"`, and `title: "<repo>"`.

If the environment doesn't answer yet, check `t3_environment_links` once;
a brand-new link can take a few seconds to show as reachable.

## 4. Launch the thread

`t3_thread_launch` with `environmentId`, the new `projectId`, a short
`title`, and the user's starting prompt as `message`, verbatim. Don't pass
a runtime mode the user didn't ask for. Reply with the thread's `link`,
the sandbox name, and its URL.

## Tear down

When asked to remove a sandbox (or after a failed provision):

```bash
/Users/dylan.goings/source/ds9/scripts/teardown.sh NAME [--local]
```

It unlinks the environment here, logs the node out of the tailnet, and
deletes the sandbox. Tell the user to remove the stale entry from each
paired device under Settings → Environments.
