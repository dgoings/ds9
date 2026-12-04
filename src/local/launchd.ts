import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Ds9Error } from "../errors.ts";
import type { Runner } from "../proc.ts";

export const LABEL = "com.ds9.sweep";
const TRIES = 3;
// `launchctl bootstrap` exits 5 for a moment after a `bootout`.
const BUSY = 5;

export interface Job { plistPath: string; plist: string; commands: string[][] }

const escapeXml = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const str = (s: string): string => `<string>${escapeXml(s)}</string>`;

export function plist(o: { program: string; path: string; log: string; env: Record<string, string> }): string {
  const vars: Record<string, string> = { ...o.env, PATH: o.path };
  const env = Object.keys(vars).sort().map(k => `    <key>${escapeXml(k)}</key>\n    ${str(vars[k]!)}\n`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${str(o.program)}
    ${str("sweep")}
  </array>
  <key>StartInterval</key>
  <integer>3600</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  ${str(o.log)}
  <key>StandardErrorPath</key>
  ${str(o.log)}
  <key>EnvironmentVariables</key>
  <dict>
${env}  </dict>
</dict>
</plist>
`;
}

// A ds9 that Homebrew installed runs from <prefix>/Cellar/ds9/<version>/libexec, which brew upgrade removes. The job
// points at <prefix>/opt/ds9/bin/ds9 instead: Homebrew keeps that link on whichever version is installed.
export function stableProgram(program: string): string {
  const keg = /^(.+)\/Cellar\/ds9\/[^/]+\/libexec\/bin\/ds9$/.exec(program);
  return keg === null ? program : `${keg[1]}/opt/ds9/bin/ds9`;
}

const plistPathOf = (home: string): string => join(home, "Library", "LaunchAgents", `${LABEL}.plist`);

async function loaded(runner: Runner, service: string): Promise<boolean> {
  return (await runner(["launchctl", "print", service])).code === 0;
}

async function bootout(runner: Runner, service: string, step: string): Promise<void> {
  const argv = ["launchctl", "bootout", service];
  const r = await runner(argv);
  if (r.code !== 0) throw new Ds9Error(step, `launchctl bootout failed (exit ${r.code}): ${r.stderr.trim()}`, { command: argv.join(" ") });
}

export async function installSweep(
  deps: { runner: Runner; home: string; uid: number; program: string; env: Record<string, string | undefined>; sleep?: (ms: number) => Promise<void> },
  opts: { dryRun?: boolean } = {},
): Promise<Job> {
  const { runner, home, uid } = deps;
  const program = stableProgram(deps.program);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  const path = deps.env.PATH;
  if (path === undefined || path === "") throw new Ds9Error("install", "PATH is not set, so the job could not find sbx or node");
  // Only these two reach the job: it reads its credentials from the keychain.
  const env: Record<string, string> = {};
  const ds9Home = deps.env.DS9_HOME;
  if (ds9Home !== undefined && ds9Home !== "") env.DS9_HOME = ds9Home;

  const logDir = join(home, ".ds9", "log");
  const target = plistPathOf(home);
  const domain = `gui/${uid}`;
  const service = `${domain}/${LABEL}`;
  const text = plist({ program, path, log: join(logDir, "sweep.log"), env });
  const job: Job = {
    plistPath: target, plist: text,
    commands: [["mkdir", "-p", logDir], ["write", target], ["launchctl", "bootout", service], ["launchctl", "bootstrap", domain, target]],
  };
  if (opts.dryRun === true) return job;

  await mkdir(logDir, { recursive: true });
  await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
  const tmp = `${target}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, target);

  if (await loaded(runner, service)) await bootout(runner, service, "install");
  const argv = ["launchctl", "bootstrap", domain, target];
  for (let attempt = 1; ; attempt++) {
    const r = await runner(argv);
    if (r.code === 0) return job;
    if (r.code !== BUSY || attempt === TRIES) {
      throw new Ds9Error("install", `launchctl bootstrap failed (exit ${r.code}): ${r.stderr.trim()}`, { command: argv.join(" "), leftBehind: [target] });
    }
    await sleep(1000);
  }
}

export async function uninstallSweep(deps: { runner: Runner; home: string; uid: number }, opts: { dryRun?: boolean } = {}): Promise<Job> {
  const target = plistPathOf(deps.home);
  const service = `gui/${deps.uid}/${LABEL}`;
  const job: Job = { plistPath: target, plist: "", commands: [["launchctl", "bootout", service], ["rm", target]] };
  if (opts.dryRun === true) return job;
  if (await loaded(deps.runner, service)) await bootout(deps.runner, service, "uninstall");
  await rm(target, { force: true });
  return job;
}
