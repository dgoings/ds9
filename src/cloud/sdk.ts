import { ClientKits, pat, Sandboxes, type ClientCreateOptions, type KitLaunchOptions, type Sandbox } from "@docker/sandboxes";
import { isSandboxGone, SandboxGone, TemplateGone } from "../errors.ts";
import type { ExecResult } from "../types.ts";
import type { Attached, AttachedSecret, CloudApi, CloudCreate, CloudSandbox, CloudSecret } from "./api.ts";

const MIB = 1024 * 1024;
const RETRY = /precondition|conflict|hibernat|stopping/i;
const NOT_FOUND = /NotFound|not.found|404/i;
const PRECONDITION = /failed.?precondition/i;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const errorText = (e: unknown) => `${(e as { name?: string } | undefined)?.name} ${(e as { message?: string } | undefined)?.message}`;

// A Date from the SDK's Sandbox class becomes ISO text, like the raw rows list() reads.
export const isoTime = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

// The SDK's error carries the code as its message ("failedPrecondition"); the server's words are in decoded.raw.message.
export function serverMessage(e: unknown): string {
  const raw = (e as { decoded?: { raw?: { message?: unknown } } } | null | undefined)?.decoded?.raw?.message;
  if (typeof raw === "string" && raw !== "") return raw;
  return e instanceof Error ? e.message : typeof (e as { message?: unknown } | null | undefined)?.message === "string" ? (e as { message: string }).message : String(e);
}

// A create from a template that isn't there is refused with HTTP 400, code invalidArgument and "unknown template: tmpl_…",
// and makes nothing (docs/spikes.md, "A create from a missing template"). Any other error is returned as it is.
export function asTemplateGone(e: unknown): unknown {
  const raw = (e as { decoded?: { raw?: { code?: unknown; message?: unknown } } } | null | undefined)?.decoded?.raw;
  if (raw?.code === "invalidArgument" && typeof raw.message === "string" && /^unknown template\b/.test(raw.message)) {
    return new TemplateGone(raw.message, { cause: e });
  }
  return e;
}

// The SDK's get by id answers 404 (its NotFoundError) when no sandbox has that id: the sandbox is gone, and a name
// that stood for it must be looked up again. Any other error is returned as it is.
export function asSandboxGone(e: unknown, id: string): unknown {
  return (e as { httpStatus?: unknown } | null | undefined)?.httpStatus === 404 ? new SandboxGone(id, { cause: e }) : e;
}

const errorFull = (e: unknown): string => {
  const x = e as { code?: unknown; name?: unknown; message?: unknown } | undefined;
  return `${x?.code} ${x?.name} ${x?.message}`;
};

// waitUntilRunning returns without throwing when the sandbox is stopping, stopped, deleting or degraded.
const running = (s: Sandbox): Sandbox => {
  if (String(s.status) !== "running") throw new Error(`ended as ${String(s.status)}`);
  return s;
};

// The cloud refuses an empty secrets list (repeated.min_items), so the storage block is left out when there are none.
// An open sandbox asks for "**" by rule: it is then open whatever the account's default policy is, and it has
// rules of its own for a later allow to add to (docs/spikes.md, check C5 of 2026-11-27).
export function launchOptions(input: CloudCreate): KitLaunchOptions {
  const allowNetworks = input.open === true ? ["**"] : input.allowNetworks;
  return {
    displayName: input.displayName,
    resources: { cpus: input.cpus, memoryMib: input.memoryMib },
    platform: { os: "linux", architecture: input.arch },
    lifecycle: { timeoutMs: input.timeoutMs, onTimeout: input.onTimeout },
    ...(input.secretIds.length === 0 ? {} : { storage: { secrets: input.secretIds } }),
    labels: input.labels,
    ...(allowNetworks === undefined ? {} : { network: { policies: [{ mode: "denyAll" as const, allowNetworks }] } }),
  };
}

type KitInput = NonNullable<ClientCreateOptions["kits"]>[number];

// One of Docker's bundled kits ("claude", "codex"), exactly as kits.launch(name) sends it. The SDK keeps the kit's
// bytes private and launch refuses an image, so this calls launch once against a stand-in client that hands back its input.
const bundled = new Map<string, KitInput>();
export function bundledKit(name: string): KitInput {
  let kit = bundled.get(name);
  if (kit === undefined) {
    kit = (ClientKits.prototype.launch.call({ client: { create: (x: unknown) => x } } as never, name, {}) as unknown as { kits: KitInput[] }).kits[0]!;
    bundled.set(name, kit);
  }
  return kit;
}
export const claudeKit = (): KitInput => bundledKit("claude");

// What a create sends. A bundled kit ("claude", "codex") goes inline as kits.launch sends it, but with the agent, which
// launch refuses: the cloud then records the sandbox's agent, and sbx carries that record across a move, so the sandbox
// comes back to the laptop as its agent and not "shell" (docs/spikes.md, "Codex 2: the agent across a move").
// A cloud template ("images/tmpl_…") gets the agent's bundled kit inline (withKit, else claude's), since an image alone
// has no kit applied and no credential handling for the agent (docs/spikes.md, S3). It gets no size either: the API
// refuses cpus with a template, which carries its own shape (plan 2026-12-02-ds9-cloud-kits, Task 1 L4).
// A registry image (imageRef) goes with no kit, and so with no agent: the cloud would record one the image may not run.
export function createInput(input: CloudCreate): ClientCreateOptions {
  const opts = launchOptions(input);
  const agent = input.agent === undefined ? {} : { agent: input.agent }; // only with a kit inline
  if (input.kit !== undefined) return { ...opts, ...agent, kits: [bundledKit(input.kit)] };
  if (input.image !== undefined) {
    const { resources: _resources, ...rest } = opts;
    return { ...rest, ...agent, image: input.image, kits: [bundledKit(input.withKit ?? "claude")] };
  }
  return { ...opts, ...(input.imageRef === undefined ? {} : { imageRef: input.imageRef }) };
}

// A stored secret as DS9 reads it. The service type is what `--secret github` matches when no display name does.
// A protobuf Timestamp as the SDK gives it: an RFC 3339 string, a Date, or { seconds, nanos }.
function stamp(t: unknown): string | undefined {
  if (typeof t === "string" && t !== "") return t;
  if (t instanceof Date && !Number.isNaN(t.getTime())) return t.toISOString();
  if (typeof t === "object" && t !== null && "seconds" in t) return JSON.stringify(t);
  return undefined;
}

export function secretRow(s: { name: string; displayName?: unknown; serviceType?: unknown; updatedAt?: unknown }): CloudSecret {
  const row: CloudSecret = { id: s.name, displayName: String(s.displayName ?? "") };
  if (typeof s.serviceType === "string" && s.serviceType !== "") row.serviceType = s.serviceType;
  const at = stamp(s.updatedAt);
  if (at !== undefined) row.updatedAt = at;
  return row;
}

// A sandbox's attached secrets, from its effectiveFeatures.storedSecrets.secrets: { secret: "secrets/…", serviceType,
// type } each, and the credential services its kits name, from kitLock.kits[].surface.credentialServices. The SDK's types
// leave both out. A sandbox made with no secret has no storedSecrets, and its claude kit names no service (measured on
// 2026-12-03, docs/spikes.md, "The secrets a cloud sandbox has attached"). A shape it can't read throws rather than
// read as nothing attached; a row with no usable id is kept without one.
export function attachedOf(resource: unknown): Attached {
  const r = resource as { effectiveFeatures?: unknown; kitLock?: { kits?: unknown } } | null | undefined;
  const features = r?.effectiveFeatures;
  if (features === null || typeof features !== "object") throw new Error("the sandbox has no effective features to read its attached secrets from");
  const stored = (features as { storedSecrets?: unknown }).storedSecrets;
  let rows: unknown[] = [];
  if (stored !== undefined) {
    const list = (stored as { secrets?: unknown } | null)?.secrets;
    if (!Array.isArray(list)) throw new Error("the sandbox's attached secrets are in a shape DS9 can't read");
    rows = list;
  }
  const secrets = rows.map((row): AttachedSecret => {
    const x = (row ?? {}) as { secret?: unknown; serviceType?: unknown };
    return {
      ...(typeof x.secret === "string" && x.secret !== "" ? { id: x.secret } : {}),
      ...(typeof x.serviceType === "string" && x.serviceType !== "" ? { serviceType: x.serviceType } : {}),
    };
  });
  const kits = Array.isArray(r?.kitLock?.kits) ? r.kitLock.kits as { surface?: { credentialServices?: unknown } }[] : [];
  const kitServices = [...new Set(kits.flatMap(k => {
    const s = k?.surface?.credentialServices;
    return Array.isArray(s) ? s.filter((x): x is string => typeof x === "string") : [];
  }))];
  return { secrets, kitServices };
}

// The API reports the effective mode as "denyAll" even for an open sandbox: the account's Open default shows up
// as a "**" entry (layer "default") in allowNetworks. So a "**" there means open.
// The "**" string is the measured value (docs/spikes.md, 2026-11-27 cloud network check).
export function effectiveMode(effective: { mode?: unknown; allowNetworks?: readonly { network?: unknown }[] } | undefined): string {
  if (effective?.allowNetworks?.some(a => a.network === "**") === true) return "allowAll";
  return String(effective?.mode);
}

// client: a stand-in for tests. Without it, a client signed in with the Docker username and token.
export function sdkApi(docker: { username: string; token: string }, client: Sandboxes = new Sandboxes({ auth: pat({ username: docker.username, personalAccessToken: docker.token }) })): CloudApi {
  return sdkApiOn(client);
}

const GONE_OR_REFUSED = new Set([403, 404]);

export function sdkApiOn(client: Sandboxes): CloudApi {
  // Each sandbox's SDK object by id, for this process only: a get by id costs about 0.1 s, and a cloud --t3 create
  // made about 25 of them. An object stays good for exec, files, network rules and renew across a stop and a start;
  // stop, start and delete send its etag, which any change makes stale, so they always get the sandbox afresh
  // (docs/spikes.md, "The SDK's sandbox object across a stop and a start").
  // Calls use a kept object only if it was got while the sandbox ran: the SDK refuses exec and files through one got
  // while it was not running, even once it runs again. Such an object is got afresh instead; create's is kept for
  // waitRunning.
  const kept = new Map<string, Sandbox>();
  // Bumped by stop, remove and forget: a get that began before one of them keeps nothing when it answers.
  const era = new Map<string, number>();
  const drop = (id: string): void => {
    kept.delete(id);
    era.set(id, (era.get(id) ?? 0) + 1);
  };
  const keep = (id: string, s: Sandbox, since: number): void => {
    if ((era.get(id) ?? 0) === since) kept.set(id, s);
  };

  const fresh = async (id: string): Promise<Sandbox> => {
    try { return await client.get(id); } catch (e) {
      kept.delete(id);
      throw asSandboxGone(e, id);
    }
  };

  // Runs fn on the sandbox's object: the one kept, else a new get, which is then kept. A kept object outlives its
  // sandbox: the endpoint then refuses a credential (403) and other calls answer 404. So on a 403 or a 404 the object
  // is dropped and the sandbox got again: a 404 there is SandboxGone, else the first error stands. fn is never run twice.
  const using = async <T>(id: string, fn: (s: Sandbox) => Promise<T>): Promise<T> => {
    const since = era.get(id) ?? 0;
    const known = kept.get(id);
    if (known === undefined || String(known.status) !== "running") {
      const s = await fresh(id);
      keep(id, s, since);
      return fn(s);
    }
    try { return await fn(known); } catch (e) {
      if (!GONE_OR_REFUSED.has((e as { httpStatus?: unknown } | null | undefined)?.httpStatus as number)) throw e;
      kept.delete(id);
      let again: Sandbox;
      try { again = await fresh(id); } catch (g) { throw isSandboxGone(g) ? g : e; }
      keep(id, again, since);
      throw e;
    }
  };

  const summary = (s: Sandbox): CloudSandbox => {
    const out: CloudSandbox = { id: s.name, displayName: s.displayName ?? "", status: String(s.status) };
    const createdAt = s.core?.createdAt;
    if (createdAt !== undefined && createdAt !== null) out.createdAt = isoTime(createdAt);
    const expiresAt = s.effectiveFeatures?.timeouts?.expiresAt;
    if (expiresAt !== undefined && expiresAt !== null) out.expiresAt = isoTime(expiresAt);
    return out;
  };

  return {
    async create(input: CloudCreate): Promise<CloudSandbox> {
      let sandbox: Sandbox;
      try {
        sandbox = await client.create(createInput(input));
      } catch (e) { throw asTemplateGone(e); }
      kept.set(sandbox.name, sandbox);
      return summary(sandbox);
    },

    async image(id: string): Promise<string | undefined> {
      return using(id, async s => s.core?.image);
    },

    async waitRunning(id: string): Promise<CloudSandbox> {
      // The object create kept is the one waited on, and the running sandbox it gives is kept.
      const since = era.get(id) ?? 0;
      const s = kept.get(id) ?? await fresh(id);
      let up: Sandbox;
      try { up = running(await s.waitUntilRunning()); } catch (e) {
        kept.delete(id);
        throw e;
      }
      keep(id, up, since);
      return summary(up);
    },

    async list(): Promise<CloudSandbox[]> {
      const out: CloudSandbox[] = [];
      for await (const s of client.allSandboxes({ query: { pageSize: 50 } })) {
        const row: CloudSandbox = { id: s.name, displayName: s.displayName ?? "", status: String(s.core?.status ?? "") };
        if (s.core?.createdAt) row.createdAt = isoTime(s.core.createdAt);
        const labels = s.core?.labels;
        if (labels !== undefined && labels !== null && Object.keys(labels).length > 0) row.labels = { ...labels };
        const agent = s.core?.agent;
        if (typeof agent === "string" && agent !== "") row.agent = agent;
        if (s.effectiveFeatures?.timeouts?.expiresAt) row.expiresAt = isoTime(s.effectiveFeatures.timeouts.expiresAt);
        out.push(row);
      }
      return out;
    },

    async run(id, argv, opts): Promise<ExecResult> {
      const r = await using(id, sandbox => sandbox.processes.run(
        { args: argv, ...(opts.env === undefined ? {} : { env: opts.env }), ...(opts.cwd === undefined ? {} : { workingDir: opts.cwd }) },
        { ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }), maxOutputBytes: 16 * MIB },
      ));
      const out: ExecResult = { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      if (r.incomplete) out.truncated = true;
      return out;
    },

    async spawn(id, argv, opts) {
      await using(id, sandbox => sandbox.processes.start({
        args: argv,
        ...(opts.env === undefined ? {} : { env: opts.env }),
        ...(opts.cwd === undefined ? {} : { workingDir: opts.cwd }),
        ...(opts.label === undefined ? {} : { label: opts.label }), // a label is single-use per sandbox, so each run brings its own
      }));
    },

    async allowed(id) {
      let policies;
      try { policies = await using(id, s => s.networkPolicies.get()); } catch (e) {
        if (PRECONDITION.test(errorFull(e))) return undefined; // the SDK's RequestError carries code "failedPrecondition" (HTTP 412)
        throw e;
      }
      const hosts: string[] = [];
      for (const r of policies.effective?.allowNetworks ?? []) if (r.network !== undefined) hosts.push(r.network);
      return hosts;
    },

    async read(id, path) {
      return using(id, s => s.files.read(path, { maxBytes: 256 * MIB }));
    },

    async write(id, path, data) {
      await using(id, s => s.files.write(path, data));
    },

    // A stopped sandbox's kept object would still exec, and an exec wakes the sandbox: so none is kept after a stop.
    async stop(id) {
      drop(id);
      await (await fresh(id)).stop();
      await (await fresh(id)).waitUntilStopped();
    },

    async start(id) {
      drop(id);
      const since = era.get(id) ?? 0;
      await (await fresh(id)).start();
      keep(id, running(await (await fresh(id)).waitUntilRunning()), since);
    },

    async renew(id, timeoutMs) {
      try { await using(id, s => s.renewTimeout({ timeoutMs })); } catch (e) {
        if (isSandboxGone(e)) throw e;
        throw new Error(serverMessage(e), { cause: e });
      }
    },

    async remove(id, opts) {
      drop(id);
      const deadline = Date.now() + 90_000;
      for (;;) {
        try {
          const deleting = await (await fresh(id)).delete();
          if (deleting !== undefined && opts?.wait !== false) await deleting.waitUntilDeleted();
          return;
        } catch (e) {
          const text = errorText(e);
          if (NOT_FOUND.test(text)) return;
          if (!RETRY.test(text) || Date.now() > deadline) throw e;
          await sleep(5_000);
        }
      }
    },

    async networkMode(id) {
      return effectiveMode((await using(id, s => s.networkPolicies.get())).effective);
    },

    async policyLog(id) {
      const out: { resource: string; decision: string; count: number; reason?: string }[] = [];
      const logs = await using(id, async s => {
        const rows = [];
        for await (const e of s.networkPolicies.logs.all()) rows.push(e);
        return rows;
      });
      for (const e of logs) {
        const row: { resource: string; decision: string; count: number; reason?: string } = {
          resource: String(e.resource), decision: String(e.decision), count: Number(e.count ?? 0),
        };
        if (e.reason) row.reason = String(e.reason);
        out.push(row);
      }
      return out;
    },

    async secrets() {
      const out: CloudSecret[] = [];
      for await (const s of client.secrets.all()) out.push(secretRow(s));
      return out;
    },

    // Got afresh: a kept object may predate a change to the sandbox.
    async attachedSecrets(id) {
      return attachedOf((await fresh(id)).resource);
    },

    forget(id) {
      drop(id);
    },

    async templateName(template) {
      const image = await client.images.get(template);
      const name = (image as { displayName?: unknown }).displayName;
      return typeof name === "string" && name !== "" ? name : undefined;
    },

    async sandboxPolicy(id) {
      const sbxId = id.split("/").pop()!;
      const policy = (await client.governance.policies.list()).find(p => String(p.name ?? "").endsWith(`${sbxId} network policy 1`));
      const hosts = policy?.allowlist?.rules?.[0]?.resources;
      if (policy === undefined || hosts === undefined) return undefined;
      return { policyId: String(policy.id), hosts: [...hosts] };
    },

    async setPolicyHosts(policyId, hosts) {
      const policy = structuredClone(await client.governance.policies.get(policyId));
      const { id: _id, orgName: _org, userId: _user, createdAt: _c, updatedAt: _u, ...body } = policy as Record<string, unknown>;
      const rule = (body as { allowlist: { rules: { resources: string[] }[] } }).allowlist.rules[0]!;
      rule.resources = hosts;
      await client.governance.policies.update(policyId, body);
    },
  };
}
