import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Ds9Error } from "./errors.ts";
import { normalizeHost } from "./units.ts";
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
    try { return normalizeHost(h); } catch (cause) {
      throw new Ds9Error("project", `.ds9/sandbox.json: "allow" has an invalid host "${h}"`, { cause });
    }
  });
  return { kits, network, allow };
}

function filePath(dir: string): string {
  return join(dir, ".ds9", "sandbox.json");
}

export async function readProject(dir: string): Promise<Project> {
  let text: string;
  try { text = await readFile(filePath(dir), "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return parseProject(undefined);
    throw new Ds9Error("project", `cannot read ${filePath(dir)}`, { cause: e });
  }
  return parseProject(text);
}

export async function saveAllow(dir: string, hosts: string[]): Promise<{ added: string[]; project: Project }> {
  const current = await readProject(dir);
  const have = new Set(current.allow);
  const wanted = [...new Set(hosts.map(normalizeHost).filter((h) => h !== "**"))];
  const added = wanted.filter((h) => !have.has(h)).sort();
  const project: Project = { kits: current.kits, network: "restricted", allow: [...new Set([...current.allow, ...wanted])].sort() };
  await mkdir(join(dir, ".ds9"), { recursive: true });
  await writeFile(filePath(dir), JSON.stringify(project, null, 2) + "\n");
  return { added, project };
}
