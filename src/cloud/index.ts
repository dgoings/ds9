import { makeDs9, type Ds9 } from "../core.ts";
import { CloudBackend } from "./backend.ts";
import type { CloudApi } from "./api.ts";
import { sdkApi } from "./sdk.ts";

export function createCloud(options: { docker: { username: string; token: string } } | { api: CloudApi }): Ds9 {
  const api = "api" in options ? options.api : sdkApi(options.docker);
  return makeDs9({ cloud: new CloudBackend(api) });
}
