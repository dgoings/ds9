// The cloud API's removal, on a stand-in for the Docker Sandboxes client.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Sandboxes } from "@docker/sandboxes";
import { bundledKit, sdkApi } from "../src/cloud/sdk.ts";

const DOCKER = { username: "u", token: "t" };

// A client whose sandboxes' delete returns a deletion that records whether it was waited for.
function client(): { calls: string[]; client: Sandboxes } {
  const calls: string[] = [];
  const fake = {
    get: async (id: string) => ({
      delete: async () => { calls.push(`delete ${id}`); return { waitUntilDeleted: async () => { calls.push(`wait ${id}`); } }; },
    }),
  };
  return { calls, client: fake as unknown as Sandboxes };
}

test("remove waits until the sandbox is gone, unless told not to wait", async () => {
  const waited = client();
  await sdkApi(DOCKER, waited.client).remove("sb-1");
  assert.deepEqual(waited.calls, ["delete sb-1", "wait sb-1"]);
  const asked = client();
  await sdkApi(DOCKER, asked.client).remove("sb-2", { wait: false });
  assert.deepEqual(asked.calls, ["delete sb-2"]);
});

test("attachedSecrets reads the sandbox afresh and gives its attached secrets", async () => {
  const got: string[] = [];
  const fake = {
    get: async (id: string) => {
      got.push(id);
      return { status: "running", resource: { effectiveFeatures: { storedSecrets: { secrets: [{ secret: "secrets/s1", serviceType: "anthropic", type: "oauthRefresh" }] } }, kitLock: { kits: [{ surface: { credentialServices: ["anthropic"] } }] } } };
    },
  };
  const api = sdkApi(DOCKER, fake as unknown as Sandboxes);
  const want = { secrets: [{ id: "secrets/s1", serviceType: "anthropic" }], kitServices: ["anthropic"] };
  assert.deepEqual(await api.attachedSecrets("sb-1"), want);
  assert.deepEqual(await api.attachedSecrets("sb-1"), want);
  assert.deepEqual(got, ["sb-1", "sb-1"]);
});

// The cloud keeps a sandbox's agent in its own record (core.agent), and sbx carries that record across a move both ways:
// a cloud sandbox made with it comes back to the laptop as that agent, not "shell" (docs/spikes.md, "Codex 2: the agent
// across a move"). kits.launch leaves it out, so a create sends the bundled kit itself, as launch would, with the agent.
test("create sends the agent's kit inline with the agent, and list reads the agent back", async () => {
  const sent: Record<string, unknown>[] = [];
  const fake = {
    create: async (input: Record<string, unknown>) => { sent.push(input); return { name: "sandboxes/sb-1", displayName: "ds9-a", status: "creating", core: {} }; },
    kits: { launch: async () => { throw new Error("kits.launch drops the agent"); } },
    allSandboxes: async function* () {
      yield { name: "sandboxes/sb-1", displayName: "ds9-a", core: { status: "running", agent: "codex", labels: { ds9: "1" } } };
      yield { name: "sandboxes/sb-2", displayName: "ds9-b", core: { status: "running" } };
    },
  };
  const api = sdkApi(DOCKER, fake as unknown as Sandboxes);
  const base = { displayName: "ds9-a", cpus: 2, memoryMib: 4096, timeoutMs: 1000, onTimeout: "stop" as const, arch: "arm64" as const, secretIds: [], labels: { ds9: "1" } };
  await api.create({ ...base, kit: "codex", agent: "codex", withKit: "codex" });
  assert.deepEqual(sent[0]!.kits, [bundledKit("codex")]);
  assert.equal(sent[0]!.agent, "codex");
  assert.deepEqual(sent[0]!.resources, { cpus: 2, memoryMib: 4096 });
  await api.create({ ...base, image: "images/tmpl_1", agent: "codex", withKit: "codex" });
  assert.equal(sent[1]!.agent, "codex");
  assert.equal(sent[1]!.image, "images/tmpl_1");
  // No agent given: none sent, as before.
  await api.create({ ...base, kit: "claude" });
  assert.equal("agent" in sent[2]!, false);
  // A registry image goes without a kit, and so without the agent: the cloud would record one the image may not have,
  // and a move would carry it. Only kit-inline and template creates were checked live (docs/spikes.md, "Codex 2").
  await api.create({ ...base, imageRef: "docker.io/acme/base:1", agent: "codex" });
  assert.equal(sent[3]!.imageRef, "docker.io/acme/base:1");
  assert.equal("agent" in sent[3]!, false);
  assert.deepEqual((await api.list()).map(s => [s.displayName, s.agent]), [["ds9-a", "codex"], ["ds9-b", undefined]]);
});
