// The cloud API's removal, on a stand-in for the Docker Sandboxes client.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Sandboxes } from "@docker/sandboxes";
import { sdkApi } from "../src/cloud/sdk.ts";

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
