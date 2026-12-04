import type { Ds9Error } from "../errors.ts";
import type { Job } from "../local/launchd.ts";
import type { MoveReport, RemoveReport } from "../box.ts";
import type { BoxInfo, NetworkEntry, SweepAction, SweepResult, Where } from "../types.ts";
import { AGENT, agentShown } from "../agents.ts";

export const USAGE = `Usage: ds9 <command> [flags]

  ds9 setup [--tailnet] [--t3] [--check] [--replace-skill] [--json]
  ds9 create --agent claude|codex [--cloud] [--name N] [--base B] [--kit K]... [--repo owner/name] [--ref R]
             [--upload DIR] [--cpus N] [--memory GB] [--ttl 8h] [--on-timeout stop|delete] [--secret S]...
             [--restricted] [--allow HOST]... [--arch arm64|amd64] [--tailnet] [--t3]
  ds9 kit build --push --agent claude|codex [--kit K]... [--tailnet] [--t3] [--name N] [--cpus N] [--memory GB]
  ds9 run --agent claude|codex [create flags] [--keep] [--cwd DIR] [--timeout 90s] [--no-upload] -- <cmd>...
  ds9 exec <box> [--cloud|--local] [--cwd DIR] [--timeout 90s] -- <cmd>...
  ds9 exec <box> --detach [--cloud|--local] [--cwd DIR] -- <cmd>...
  ds9 runs <box> [--cloud|--local]
  ds9 logs <box> <run> [--cloud|--local] [--stderr] [--follow]
  ds9 kill <box> <run> [--cloud|--local] [--signal TERM|KILL|INT|HUP]
  ds9 ls
  ds9 stop <box> [--cloud|--local]
  ds9 start <box> [--cloud|--local]
  ds9 rm <box> [--cloud|--local] [--force]
  ds9 net <box> [--cloud|--local]
  ds9 net allow <box> <host>... [--cloud|--local] [--restart]
  ds9 net save <box> [--cloud|--local] [--dir DIR]
  ds9 agent <box> "<prompt>" [--model M] [--effort E] [--resume ID] [--permission-mode P] [--cwd DIR] [--ttl 8h] [--detach] [--cloud|--local]
  ds9 agent <box> [flags] -- "<prompt>"
  ds9 agent status <box> [run] [--cloud|--local]
  ds9 agent attach <box> [run] [--cloud|--local]
  ds9 move <box> --to cloud|local [--ttl 8h] [--no-backup]
  ds9 sweep [--dry-run]
  ds9 sweep install [--dry-run]
  ds9 sweep uninstall [--dry-run]
  ds9 serve <box> <port> [--cloud|--local]
  ds9 link <box> [--cloud|--local]
  ds9 pair <box> [--device D] [--https] [--cloud|--local]
  ds9 login claude|codex [--cloud]
  ds9 login status
  ds9 thread <box> "<prompt>" [--model M] [--effort E] [--title T] [--wait] [--cloud|--local]
  ds9 thread <box> [flags] -- "<prompt>"
  ds9 thread send <box> <thread> "<message>" [--wait] [--cloud|--local]
  ds9 thread status <box> <thread> [--cloud|--local]
  ds9 version

Every command takes --json. --cloud or --local picks the copy in the cloud or on the laptop
when both sides have a sandbox of that name.
`;

// A line of our own goes on a line of its own, even after output that did not end in a newline.
export function lineBreak(text: string): string {
  return text === "" || text.endsWith("\n") ? "" : "\n";
}

export const warningLine = (text: string): string => `ds9: warning: ${text}\n`;

// `where`: the side of the copy the command ran in, for the flag of the allow line.
export function refusedLine(entry: NetworkEntry, box: string, kept: boolean, where: Where): string {
  return `ds9: refused ${entry.host} (${entry.count}). ` +
    (kept ? `Allow it: ds9 net allow ${box} ${entry.host} ${where === "cloud" ? "--cloud" : "--local"}` : `Allow it next time: --allow ${entry.host}`) + "\n";
}

export const TRUNCATED = "the output was cut at the size limit";

export function age(createdAt: string | undefined, now: Date): string {
  if (createdAt === undefined) return "-";
  const then = Date.parse(createdAt);
  if (Number.isNaN(then)) return "-";
  const minutes = Math.max(0, Math.floor((now.getTime() - then) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}

// Each column is as wide as its longest value plus two spaces; a line has no trailing spaces.
export function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map(r => r[i]!.length)) + 2);
  return rows.map(r => r.map((c, i) => c.padEnd(widths[i]!)).join("").trimEnd() + "\n").join("");
}

export function boxTable(boxes: BoxInfo[], now: Date): string {
  return table([
    ["NAME", "SIDE", "AGENT", "STATUS", "NETWORK", "AGE"],
    ...boxes.map(b => [b.name, b.where, agentShown(b), b.status, b.network ?? "-", age(b.createdAt, now)]),
  ]);
}

export function entryList(title: string, entries: NetworkEntry[]): string {
  const width = Math.max(0, ...entries.map(e => e.host.length)) + 2;
  return `${title} (${entries.length})\n` + entries.map(e => `  ${e.host.padEnd(width)}${e.count}\n`).join("");
}

export function removed(report: RemoveReport): string {
  return `Removed ${report.name}\n` +
    report.backedUp.map(p => `Pushed unsaved work in ${p}\n`).join("") +
    report.skipped.map(p => `Nothing pushed for ${p}\n`).join("");
}

export function moved(report: MoveReport): string {
  return `Moved ${report.name} to ${report.to === "cloud" ? "the cloud" : "the laptop"}.\n` + report.backedUp.map(p => `Backed up: ${p}\n`).join("");
}

// A run the move stopped, and how to go on with it where the sandbox is now: ds9 agent runs the sandbox's agent, and
// resumes its session there.
export function stoppedLine(report: MoveReport, run: MoveReport["interrupted"][number]): string {
  if (run.kind !== "agent" || run.sessionId === undefined) return `ds9: stopped run ${run.run}\n`;
  return `ds9: stopped ${run.agent === undefined ? "agent" : AGENT[run.agent].title} run ${run.run}. Resume it: ds9 agent ${report.name} ${report.to === "cloud" ? "--cloud" : "--local"} --resume ${run.sessionId} "<what to do next>"\n`;
}

const SWEEP_WORDS: Record<SweepAction["kind"], string> = {
  renew: "renew", stop: "stop", remove: "remove", "remove-source": "remove move source", "remove-template": "remove move template", upkeep: "",
};

export function sweepText(result: SweepResult, dryRun: boolean): string {
  if (result.actions.length === 0 && result.warnings.length === 0) return "nothing to sweep\n";
  return result.actions.map(a => `${dryRun ? "[dry run] " : ""}${a.kind === "upkeep" ? a.reason : `${SWEEP_WORDS[a.kind]} ${a.name}: ${a.reason}`}${a.error === undefined ? "" : ` FAILED: ${a.error}`}\n`).join("") +
    result.warnings.map(w => `warning: ${w}\n`).join("");
}

const RUN_STATES = (s: { state: string; exitCode?: number }): string => (s.state === "exited" ? `exited (${s.exitCode})` : s.state);

// The runs of a sandbox, oldest first. The command is cut at 60 characters.
export function runTable(runs: { run: string; kind: string; state: string; exitCode?: number; startedAt: string; argv: string[] }[]): string {
  return table([
    ["RUN", "KIND", "STATE", "STARTED", "COMMAND"],
    ...runs.map(r => [r.run, r.kind, RUN_STATES(r), r.startedAt, r.argv.join(" ").slice(0, 60)]),
  ]);
}

export function errorJson(e: Ds9Error): string {
  const error: Record<string, unknown> = { step: e.step, message: e.message };
  if (e.command !== undefined) error.command = e.command;
  error.leftBehind = e.leftBehind;
  return JSON.stringify({ ok: false, error }) + "\n";
}

// What `ds9 sweep install` and `uninstall` print. A dry run prints the plist, then each command.
export function sweepJobText(verb: "install" | "uninstall", job: Job, dryRun: boolean): string {
  if (dryRun) return job.plist + job.commands.map(c => c.join(" ") + "\n").join("");
  return verb === "install"
    ? `Installed and loaded ${job.plistPath}. It runs ds9 sweep every hour. The log is ~/.ds9/log/sweep.log\n`
    : `Removed ${job.plistPath}\n`;
}
