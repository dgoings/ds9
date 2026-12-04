// The cloud template each kit set was built into, kept on this laptop so a cloud create with kits can skip the build
// sandbox that only finds out the template is there (docs/spikes.md, "Where create spends its time").
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { KitTemplates } from "../types.ts";
import { BUILD_CPUS, BUILD_MEMORY_GB, TEMPLATE } from "./kitset.ts";
import { AGENT, type Agent } from "../agents.ts";

export const RECORD_FILE = "kit-templates.json";

interface Entry { template: string; kits: string[]; savedAt: string }
interface RecordFile { version: 1; templates: { [key: string]: Entry } }
const KEY = /^[0-9a-f]{64}$/;

// What a template is built from. A template belongs to one Docker account and has the size and platform it was built at.
export interface KeyParts { account: string; base: string; kits: string[]; cpus: number; memoryGb: number; platform: string }

// The platform of every kit-set template: kits in the cloud are built as arm64, and --arch amd64 is refused with them.
export const TEMPLATE_PLATFORM = "linux/arm64";

// A hash of every file in a kit folder, by its path in the folder, in a stable order. A link is its target's text.
async function folderHash(dir: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (rel: string): Promise<void> => {
    const names = (await readdir(join(dir, rel))).sort();
    for (const name of names) {
      const path = rel === "" ? name : `${rel}/${name}`;
      const s = await lstat(join(dir, path));
      if (s.isDirectory()) { hash.update(`d ${path}\0`); await walk(path); }
      else if (s.isSymbolicLink()) hash.update(`l ${path}\0${await readlink(join(dir, path))}\0`);
      else if (s.isFile()) {
        const data = await readFile(join(dir, path));
        hash.update(`f ${path}\0${s.mode & 0o111 ? "x" : "-"}${data.length}\0`);
        hash.update(data);
      }
    }
  };
  await walk("");
  return hash.digest("hex");
}

// The record's key for a kit set. Undefined when a kit isn't a folder on this laptop, such as a published kit:
// its contents can't be hashed here, so it is never recorded.
export async function kitSetKey(parts: KeyParts): Promise<string | undefined> {
  const kits: string[] = [];
  for (const kit of parts.kits) {
    const dir = resolve(kit);
    try { if (!(await stat(dir)).isDirectory()) return undefined; } catch { return undefined; }
    kits.push(await folderHash(dir));
  }
  const { account, base, cpus, memoryGb, platform } = parts;
  return createHash("sha256").update(JSON.stringify({ version: 1, account, base, kits, cpus, memoryGb, platform })).digest("hex");
}

const isEntry = (e: unknown): e is Entry => {
  const x = e as Partial<Entry> | null;
  return typeof x === "object" && x !== null && typeof x.template === "string" && TEMPLATE.test(x.template);
};

// A missing, unreadable or malformed file is an empty record.
async function load(file: string): Promise<RecordFile> {
  const empty: RecordFile = { version: 1, templates: {} };
  let data: unknown;
  try { data = JSON.parse(await readFile(file, "utf8")); } catch { return empty; }
  const x = data as Partial<RecordFile> | null;
  if (typeof x !== "object" || x === null || x.version !== 1 || typeof x.templates !== "object" || x.templates === null || Array.isArray(x.templates)) return empty;
  const templates: { [key: string]: Entry } = {};
  for (const [key, entry] of Object.entries(x.templates)) if (KEY.test(key) && isEntry(entry)) templates[key] = entry;
  return { version: 1, templates };
}

// Written to a file beside it, then renamed over it, so a reader never sees half a record.
async function store(home: string, file: string, record: RecordFile): Promise<void> {
  await mkdir(home, { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(record, null, 2) + "\n");
    await rename(temp, file);
  } catch (e) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw e;
  }
}

// The record in <home>/kit-templates.json for one Docker account. Two creates that save at once may lose one entry,
// which costs only a build the next time.
export function kitTemplates(opts: { home: string; account: string }): KitTemplates {
  const file = join(opts.home, RECORD_FILE);
  const platform = TEMPLATE_PLATFORM;
  // The base is the agent's kit, so a Claude kit set's key is what it was before DS9 had a second agent.
  const key = (agent: Agent, kits: string[], size: { cpus?: number; memoryGb?: number }): Promise<string | undefined> =>
    kitSetKey({ account: opts.account, base: AGENT[agent].base, kits, cpus: size.cpus ?? BUILD_CPUS, memoryGb: size.memoryGb ?? BUILD_MEMORY_GB, platform });
  return {
    async find(agent, kits, size) {
      try {
        const k = await key(agent, kits, size);
        return k === undefined ? undefined : (await load(file)).templates[k]?.template;
      } catch { return undefined; }
    },
    async save(agent, kits, size, template) {
      const k = await key(agent, kits, size);
      if (k === undefined) return;
      const record = await load(file);
      record.templates[k] = { template, kits: kits.map(kit => resolve(kit)), savedAt: new Date().toISOString() };
      await store(opts.home, file, record);
    },
    async forget(agent, kits, size) {
      const k = await key(agent, kits, size);
      if (k === undefined) return;
      const record = await load(file);
      if (!Object.hasOwn(record.templates, k)) return;
      delete record.templates[k];
      await store(opts.home, file, record);
    },
  };
}
