// The templates `sbx move` leaves behind: one named `moved-<sandbox>-<hash>` on the side a sandbox arrives on.
import { Ds9Error } from "../errors.ts";
import type { Runner } from "../proc.ts";
import type { Where } from "../types.ts";

export interface Template { where: Where; id: string; name: string; createdAt?: string } // id: what `sbx template rm` takes

// A laptop row is an image: {id, repository, tag, created_at}. Two rows can share an id, so the one to remove is
// <repository>:<tag>. A cloud row is {id: "tmpl_…", name, created_at}.
interface Row { id?: unknown; name?: unknown; repository?: unknown; tag?: unknown; created_at?: unknown }

const sbx = (where: Where, ...args: string[]): string[] => (where === "cloud" ? ["sbx", "--cloud", ...args] : ["sbx", ...args]);

async function must(runner: Runner, argv: string[], what: string): Promise<string> {
  const r = await runner(argv);
  if (r.code !== 0) {
    const detail = (r.stderr.trim() || r.stdout.trim() || "no output").slice(-2000);
    throw new Ds9Error("templates", `sbx template ${what} exited ${r.code}: ${detail}`, { command: argv.join(" ") });
  }
  return r.stdout;
}

function template(where: Where, row: Row): Template | undefined {
  let id: string;
  let name: string;
  if (where === "local") {
    if (typeof row.repository !== "string") return undefined;
    id = `${row.repository}:${typeof row.tag === "string" ? row.tag : "latest"}`;
    name = row.repository.split("/").at(-1)!;
  } else {
    if (typeof row.id !== "string" || typeof row.name !== "string") return undefined;
    id = row.id;
    name = row.name;
  }
  return { where, id, name, ...(typeof row.created_at === "string" ? { createdAt: row.created_at } : {}) };
}

// Only names that start "moved-".
export async function movedTemplates(runner: Runner, where: Where): Promise<Template[]> {
  const argv = sbx(where, "template", "ls", "--json");
  const stdout = await must(runner, argv, "ls");
  let rows: unknown;
  try { rows = stdout.trim() === "" ? [] : JSON.parse(stdout); } catch (e) {
    throw new Ds9Error("templates", "the template listing is not JSON", { command: argv.join(" "), cause: e });
  }
  if (!Array.isArray(rows)) throw new Ds9Error("templates", "the template listing is not a list", { command: argv.join(" ") });
  return rows.map(row => template(where, row as Row)).filter((t): t is Template => t !== undefined && t.name.startsWith("moved-"));
}

export async function removeTemplate(runner: Runner, t: Template): Promise<void> {
  await must(runner, sbx(t.where, "template", "rm", "--force", t.id), "rm");
}

// "moved-ds9-x-93e532cc" -> "ds9-x": the name without "moved-" and the last "-<hash>".
export function sandboxOf(templateName: string): string | undefined {
  return /^moved-(.+)-[0-9a-f]+$/.exec(templateName)?.[1];
}
