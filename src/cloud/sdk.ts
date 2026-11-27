import { pat, Sandboxes, type KitLaunchOptions, type Sandbox } from "@docker/sandboxes";
import type { ExecResult } from "../types.ts";
import type { CloudApi, CloudCreate, CloudSandbox } from "./api.ts";

const MIB = 1024 * 1024;
const RETRY = /precondition|conflict|hibernat|stopping/i;
const NOT_FOUND = /NotFound|not.found|404/i;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const errorText = (e: unknown) => `${(e as { name?: string } | undefined)?.name} ${(e as { message?: string } | undefined)?.message}`;

export function sdkApi(docker: { username: string; token: string }): CloudApi {
  const client = new Sandboxes({ auth: pat({ username: docker.username, personalAccessToken: docker.token }) });

  const handle = (id: string): Promise<Sandbox> => client.get(id);

  const summary = (s: Sandbox): CloudSandbox => {
    const out: CloudSandbox = { id: s.name, displayName: s.displayName ?? "", status: String(s.status) };
    const createdAt = s.core?.createdAt;
    if (createdAt !== undefined && createdAt !== null) out.createdAt = String(createdAt);
    const expiresAt = s.effectiveFeatures?.timeouts?.expiresAt;
    if (expiresAt !== undefined && expiresAt !== null) out.expiresAt = String(expiresAt);
    return out;
  };

  return {
    async create(input: CloudCreate): Promise<CloudSandbox> {
      const opts: KitLaunchOptions = {
        displayName: input.displayName,
        resources: { cpus: input.cpus, memoryMib: input.memoryMib },
        platform: { os: "linux", architecture: input.arch },
        lifecycle: { timeoutMs: input.timeoutMs, onTimeout: input.onTimeout },
        storage: { secrets: input.secretIds },
        labels: input.labels,
        ...(input.allowNetworks === undefined ? {} : { network: { policies: [{ mode: "denyAll" as const, allowNetworks: input.allowNetworks }] } }),
      };
      const sandbox = input.kit !== undefined
        ? await client.kits.launch(input.kit, opts)
        : await client.create({ ...opts, ...(input.image === undefined ? { imageRef: input.imageRef } : { image: input.image }) });
      return summary(sandbox);
    },

    async waitRunning(id: string): Promise<CloudSandbox> {
      return summary(await (await handle(id)).waitUntilRunning());
    },

    async list(): Promise<CloudSandbox[]> {
      const out: CloudSandbox[] = [];
      for await (const s of client.allSandboxes({ query: { pageSize: 50 } })) {
        const row: CloudSandbox = { id: s.name, displayName: s.displayName ?? "", status: String(s.core?.status ?? "") };
        if (s.core?.createdAt) row.createdAt = String(s.core.createdAt);
        if (s.effectiveFeatures?.timeouts?.expiresAt) row.expiresAt = String(s.effectiveFeatures.timeouts.expiresAt);
        out.push(row);
      }
      return out;
    },

    async run(id, argv, opts): Promise<ExecResult> {
      const sandbox = await handle(id);
      const r = await sandbox.processes.run(
        { args: argv, ...(opts.env === undefined ? {} : { env: opts.env }), ...(opts.cwd === undefined ? {} : { workingDir: opts.cwd }) },
        { ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }), maxOutputBytes: 16 * MIB },
      );
      const out: ExecResult = { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      if (r.incomplete) out.truncated = true;
      return out;
    },

    async allowed(id) {
      const policies = await (await handle(id)).networkPolicies.get();
      return (policies.effective?.allowNetworks ?? []).map(r => String((r as { network?: string }).network));
    },

    async read(id, path) {
      return (await handle(id)).files.read(path, { maxBytes: 256 * MIB });
    },

    async write(id, path, data) {
      await (await handle(id)).files.write(path, data);
    },

    async stop(id) {
      const sandbox = await handle(id);
      await sandbox.stop();
      await (await handle(id)).waitUntilStopped();
    },

    async start(id) {
      const sandbox = await handle(id);
      await sandbox.start();
      await (await handle(id)).waitUntilRunning();
    },

    async renew(id, timeoutMs) {
      await (await handle(id)).renewTimeout({ timeoutMs });
    },

    async remove(id) {
      const deadline = Date.now() + 90_000;
      for (;;) {
        try {
          const deleting = await (await handle(id)).delete();
          if (deleting !== undefined) await deleting.waitUntilDeleted();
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
      return String((await (await handle(id)).networkPolicies.get()).effective?.mode);
    },

    async policyLog(id) {
      const out: { resource: string; decision: string; count: number; reason?: string }[] = [];
      for await (const e of (await handle(id)).networkPolicies.logs.all()) {
        const row: { resource: string; decision: string; count: number; reason?: string } = {
          resource: String(e.resource), decision: String(e.decision), count: Number(e.count ?? 0),
        };
        if (e.reason) row.reason = String(e.reason);
        out.push(row);
      }
      return out;
    },

    async secrets() {
      const out: { id: string; displayName: string }[] = [];
      for await (const s of client.secrets.all()) out.push({ id: s.name, displayName: String(s.displayName ?? "") });
      return out;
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
