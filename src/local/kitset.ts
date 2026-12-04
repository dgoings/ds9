import { Ds9Error } from "../errors.ts";
import { validateName } from "../names.ts";
import type { Runner } from "../proc.ts";
import type { CloudApi } from "../cloud/api.ts";
import type { KitSet } from "../types.ts";
import { AGENT, isAgent, type Agent } from "../agents.ts";
import { BUILDER, ensureBuilder } from "./sbx.ts";
import { timed } from "../timing.ts";

export const BUILD_LIMIT_MS = 30 * 60_000;
export const TEMPLATE = /^images\/tmpl_[A-Za-z0-9]+$/;
// The size a build's template has when none is asked for. Its base is the agent's (src/agents.ts).
export const BUILD_CPUS = 2;
export const BUILD_MEMORY_GB = 4;

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// The agent a template was built for, from the name sbx gives a kit-set template: "<kit>-sbx-kit-set-<base>-<hash>-…"
// (sbx --cloud template ls, 2026-12-04). Undefined when the name doesn't say, as for a template a move left.
export function templateAgent(name: string | undefined): Agent | undefined {
  const base = /-sbx-kit-set-([a-z0-9]+)-[0-9a-f]+-/.exec(name ?? "")?.[1];
  return isAgent(base) ? base : undefined;
}

// The throwaway sandbox that builds the kits for `name`: valid whenever `name` is, and at most 39 characters.
export function buildName(name: string): string {
  return `${name.slice(0, 35).replace(/-+$/, "")}-kit`;
}

// Builds the kits into a cloud template with `sbx --cloud create`, reads the template from the API and removes the build sandbox.
export async function buildKitSet(
  deps: { runner: Runner; api: CloudApi },
  kits: string[],
  opts: { name: string; agent: Agent; cpus?: number; memoryGb?: number },
): Promise<KitSet> {
  const { runner, api } = deps;
  const build = buildName(opts.name);
  validateName(build);
  // The build name must be free, and only a sandbox this build made is ever removed: one that was there before is someone's.
  let before;
  try { before = await timed("kits list before", () => api.list()); } catch (e) {
    throw new Ds9Error("kits", `could not list cloud sandboxes to check that ${build} is free: ${reason(e)}`, { cause: e });
  }
  if (before.some(s => s.displayName === build)) {
    throw new Ds9Error("kits", `a cloud sandbox named ${build} already exists, and a kit build needs that name. Remove it or give another --name`);
  }
  const known = new Set(before.map(s => s.id));
  await timed("kits buildx builder", () => ensureBuilder(runner, "kits"));
  const argv = ["sbx", "--cloud", "create", "--name", build, "--cpus", String(opts.cpus ?? BUILD_CPUS), "--memory", `${opts.memoryGb ?? BUILD_MEMORY_GB}g`,
    "--ttl", "30m", "--on-timeout", "delete", AGENT[opts.agent].base];
  for (const kit of kits) argv.push("--kit", kit);
  const command = argv.join(" ");
  const r = await timed("kits sbx cloud create", () => runner(argv, { env: { BUILDX_BUILDER: BUILDER }, input: "", timeoutMs: BUILD_LIMIT_MS }));
  let made;
  let listError: unknown;
  try { made = (await timed("kits list after", () => api.list())).find(s => s.displayName === build && !known.has(s.id)); } catch (e) { listError = e; }
  if (r.code !== 0) {
    const left: string[] = listError === undefined ? [] : [`cloud sandbox ${build}`];
    if (made !== undefined) {
      try { await api.remove(made.id); } catch { left.push(`cloud sandbox ${build}`); }
    }
    const detail = (r.stderr.trim() !== "" ? r.stderr : r.stdout).trim().slice(-2000) || `exit ${r.code}`;
    throw new Ds9Error("kits", `sbx could not build the kits: ${detail}`, { command, leftBehind: left });
  }
  if (listError !== undefined) {
    throw new Ds9Error("kits", `could not list cloud sandboxes to find ${build}: ${reason(listError)}`, { command, leftBehind: [`cloud sandbox ${build}`], cause: listError });
  }
  if (made === undefined) throw new Ds9Error("kits", `sbx made no sandbox named ${build}, so the kits' template is not known`, { command });
  let image: string | undefined;
  try {
    const id = made.id;
    image = await timed("kits read image", () => api.image(id));
  } catch (e) {
    const left = await removeQuietly(api, made.id, build);
    throw new Ds9Error("kits", `could not read the image of ${build}: ${reason(e)}`, { command, leftBehind: left, cause: e });
  }
  if (image === undefined || !TEMPLATE.test(image)) {
    const left = await removeQuietly(api, made.id, build);
    throw new Ds9Error("kits", `${build} runs from ${image ?? "no image"}, not a cloud template, so the kits' template is not known`, { command, leftBehind: left });
  }
  const warnings: string[] = [];
  try {
    const id = made.id;
    // Asked for, not waited for: the template is already known, and the sandbox goes on its own.
    await timed("kits remove build sandbox", () => api.remove(id, { wait: false }));
  } catch (e) {
    warnings.push(`couldn't remove the build sandbox ${build} (${reason(e)}). Remove it: ds9 rm ${build} --force --cloud`);
  }
  return { template: image, warnings };
}

async function removeQuietly(api: CloudApi, id: string, build: string): Promise<string[]> {
  try { await api.remove(id); return []; } catch { return [`cloud sandbox ${build}`]; }
}
