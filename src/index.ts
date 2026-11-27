import { makeDs9, type Ds9 } from "./core.ts";
import { CloudBackend } from "./cloud/backend.ts";
import type { CloudApi } from "./cloud/api.ts";
import { sdkApi } from "./cloud/sdk.ts";
import { SbxBackend } from "./local/sbx.ts";
import { check, spawnRunner, type Runner } from "./proc.ts";
import { readProject, saveAllow } from "./project.ts";
import { snapshot } from "./snapshot.ts";
import { resolve } from "node:path";

export interface Ds9Options { docker?: { username: string; token: string }; runner?: Runner; cloudApi?: CloudApi }

export function createDs9(options: Ds9Options = {}): Ds9 {
  const runner = options.runner ?? spawnRunner;
  const api = options.cloudApi ?? (options.docker !== undefined ? sdkApi(options.docker) : undefined);
  return makeDs9({
    local: new SbxBackend(runner),
    ...(api === undefined ? {} : {
      cloud: new CloudBackend(api, {
        cliAllow: async (name, hosts) => {
          await check(runner, "allow", ["sbx", "--cloud", "policy", "allow", "network", "--sandbox", name, hosts.join(",")]);
        },
      }),
    }),
    project: readProject,
    saveAllow,
    kitPath: (dir, entry) => resolve(dir, entry),
    snapshot: dir => snapshot(dir, runner),
  });
}
