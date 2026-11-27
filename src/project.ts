import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Ds9Error } from "./errors.ts";
import { allowHost, EVERY_HOST, normalizeHost } from "./units.ts";
import type { Project } from "./types.ts";

export const EMPTY_PROJECT: Project = { kits: [], network: "open", allow: [] };

const KEYS = new Set(["kits", "network", "allow"]);

function bad(why: string): Ds9Error {
  return new Ds9Error("project", `.ds9/sandbox.json: ${why}`);
}

function stringList(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v !== "")) {
    throw bad(`"${key}" must be a list of non-empty strings`);
  }
  return value as string[];
}

export function parseProject(json: string | undefined): Project {
  if (json === undefined) return { kits: [], network: "open", allow: [] };
  let data: unknown;
  try { data = JSON.parse(json); } catch (cause) {
    throw new Ds9Error("project", ".ds9/sandbox.json is not valid JSON", { cause });
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw bad("must be a JSON object");
  const obj = data as Record<string, unknown>;
  for (const key of Object.keys(obj)) if (!KEYS.has(key)) throw bad(`unknown key "${key}"`);
  const kits = obj.kits === undefined ? [] : stringList(obj.kits, "kits");
  const network = obj.network ?? "open";
  if (network !== "open" && network !== "restricted") throw bad(`"network" must be "open" or "restricted"`);
  const allow = (obj.allow === undefined ? [] : stringList(obj.allow, "allow")).map((h) => {
    try { return allowHost(h); } catch (cause) {
      if (cause instanceof Ds9Error && cause.message === EVERY_HOST) throw bad(EVERY_HOST);
      throw new Ds9Error("project", `.ds9/sandbox.json: "allow" has an invalid host "${h}"`, { cause });
    }
  });
  return { kits, network, allow };
}

function filePath(dir: string): string {
  return join(dir, ".ds9", "sandbox.json");
}

// The text of the project file in `dir`, or undefined when there is none.
async function readIn(dir: string): Promise<string | undefined> {
  try { return await readFile(filePath(dir), "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Ds9Error("project", `cannot read ${filePath(dir)}`, { cause: e });
  }
}

// The folders a project file is looked for in: `dir`, then each folder above it up to the first one with a
// `.git` (a folder or a file). With no `.git` anywhere above, only `dir`.
async function searched(dir: string): Promise<string[]> {
  const chain: string[] = [];
  for (let d = resolve(dir); ; d = dirname(d)) {
    chain.push(d);
    if (await lstat(join(d, ".git")).then(() => true, () => false)) return chain;
    if (dirname(d) === d) return [resolve(dir)];
  }
}

// The nearest project file and the folder that holds its `.ds9`, which is where a `./` kit is resolved.
// With no file, the empty project and `dir`.
export async function findProject(dir: string): Promise<{ dir: string; project: Project }> {
  for (const d of await searched(dir)) {
    const text = await readIn(d);
    if (text !== undefined) return { dir: d, project: parseProject(text) };
  }
  return { dir, project: parseProject(undefined) };
}

export async function readProject(dir: string): Promise<Project> {
  return (await findProject(dir)).project;
}

// Updates the project file `findProject` finds; with none, writes a new one in `dir`.
export async function saveAllow(dir: string, hosts: string[]): Promise<{ added: string[]; project: Project }> {
  const { dir: home, project: current } = await findProject(dir);
  const have = new Set(current.allow);
  const wanted = [...new Set(hosts.map(normalizeHost).filter((h) => h !== "**"))];
  const added = wanted.filter((h) => !have.has(h)).sort();
  const project: Project = { kits: current.kits, network: "restricted", allow: [...new Set([...current.allow, ...wanted])].sort() };
  await mkdir(join(home, ".ds9"), { recursive: true });
  await writeFile(filePath(home), JSON.stringify(project, null, 2) + "\n");
  return { added, project };
}
