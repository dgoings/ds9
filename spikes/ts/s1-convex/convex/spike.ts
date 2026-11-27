"use node";
// Spike S1: create a cloud sandbox, run a command in it and delete it,
// all from a Convex Node action. Plan Task 2.
import { action } from "./_generated/server";
import { pat, Sandboxes } from "@docker/sandboxes";

export const roundTrip = action({
  args: {},
  handler: async () => {
    const client = new Sandboxes({
      auth: pat({
        username: process.env.DOCKER_USERNAME!,
        personalAccessToken: process.env.DOCKER_PAT!,
      }),
    });
    const ms = { create: 0, run: 0, remove: 0 };
    let sandbox;
    try {
      let t = Date.now();
      sandbox = await client.kits.launchAndWait("shell", {
        displayName: "ds9-s1",
        resources: "micro",
        lifecycle: { timeoutMs: 60 * 60 * 1000, onTimeout: "stop" },
      });
      ms.create = Date.now() - t;
      const status = sandbox.status;

      t = Date.now();
      const result = await sandbox.processes.run(
        { args: ["sh", "-c", "echo hello && uname -m"] },
        { timeoutMs: 120_000 },
      );
      ms.run = Date.now() - t;

      t = Date.now();
      const latest = await sandbox.refresh();
      const deleting = await latest.delete();
      if (deleting) await deleting.waitUntilDeleted();
      sandbox = undefined;
      ms.remove = Date.now() - t;

      return {
        status,
        exitCode: result.exitCode,
        stdout: result.stdout,
        node: process.version,
        ms,
      };
    } finally {
      if (sandbox) {
        try {
          const latest = await sandbox.refresh();
          const deleting = await latest.delete();
          if (deleting) await deleting.waitUntilDeleted();
        } catch {
          // The TTL removes it if this also fails.
        }
      }
      await client.close();
    }
  },
});
