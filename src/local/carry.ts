import { Ds9Error } from "../errors.ts";
import type { Box } from "../box.ts";
import type { ExecResult } from "../types.ts";

export const CARRY = "/home/agent/.ds9/carry/claude.tgz";

const HOME = "/home/agent";
const LIMIT_MS = 120_000;
type Target = Pick<Box, "exec" | "info">;

// The scripts take the home folder as $1. GNU tar exits 1 when a file changed while it was read (an agent
// mid-task appends to its transcript) and the archive is still good; 2 or more is fatal. A ~/.claude that
// can't be entered fails the pack, so a move never goes ahead without the transcripts.
const PACK = [
  `h=$1; umask 077; mkdir -p "$h/.ds9/carry" || exit 1; rm -f "$h/.ds9/carry/claude.tgz" || exit 1;`,
  `[ -d "$h/.claude" ] || { echo none; exit 0; };`,
  `cd "$h/.claude" || exit 1;`,
  `set --; for d in projects sessions todos shell-snapshots statsig; do [ -e "$d" ] && set -- "$@" "$d"; done;`,
  `if [ "$#" -eq 0 ]; then echo none; else tar czf "$h/.ds9/carry/claude.tgz" "$@"; rc=$?;`,
  `if [ "$rc" -le 1 ]; then echo packed; else exit "$rc"; fi; fi`,
].join(" ");
const LIST = `cd "$1/.claude" 2>/dev/null && find projects -name '*.jsonl' 2>/dev/null | sort; true`;
// The archive stays until settle has seen every transcript arrive.
const UNPACK = `mkdir -p "$1/.claude" && tar xzf "$1/.ds9/carry/claude.tgz" -C "$1/.claude"`;
const REMOVE = `rm -f "$1/.ds9/carry/claude.tgz"`;

function run(box: Target, name: string, script: string): Promise<ExecResult> {
  return box.exec(["sh", "-c", script, name, HOME], { cwd: "/", timeoutMs: LIMIT_MS });
}

const detail = (r: ExecResult): string => (r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`);

// true: an archive was made. false: there was nothing to pack.
export async function pack(box: Target): Promise<boolean> {
  let r: ExecResult;
  try { r = await run(box, "ds9-pack", PACK); } catch (e) {
    throw new Ds9Error("carry", `could not pack the Claude folders in ${box.info.name}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  if (r.exitCode !== 0) throw new Ds9Error("carry", `could not pack the Claude folders in ${box.info.name}: ${detail(r)}`);
  return r.stdout.trim().split("\n").pop() === "packed";
}

// Every *.jsonl under ~/.claude/projects, as a path from ~/.claude, sorted.
export async function transcripts(box: Target): Promise<string[]> {
  const r = await run(box, "ds9-transcripts", LIST);
  return r.stdout.split("\n").filter(l => l !== "");
}

// After the arrival: unpack the archive if a transcript is missing, and remove it once none is.
export async function settle(box: Target, before: string[], packed: boolean): Promise<{ missing: string[]; unpacked: boolean }> {
  const lacking = async (): Promise<string[]> => { const there = new Set(await transcripts(box)); return before.filter(t => !there.has(t)); };
  let missing = await lacking();
  let unpacked = false;
  if (missing.length > 0 && packed) {
    const r = await run(box, "ds9-unpack", UNPACK);
    if (r.exitCode !== 0) {
      throw new Ds9Error("carry", `could not unpack the Claude folders in ${box.info.name}: ${detail(r)}`, { leftBehind: [CARRY] });
    }
    unpacked = true;
    missing = await lacking();
  }
  if (missing.length === 0) await run(box, "ds9-carry-remove", REMOVE);
  return { missing, unpacked };
}
