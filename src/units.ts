import { Ds9Error } from "./errors.ts";

const DURATION = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;
// Names that mean the laptop itself, as seen from a sandbox.
export const LAPTOP = new Set(["localhost", "host.docker.internal"]);
const HOST = /^[a-z0-9*][a-z0-9.*-]*(:\d{1,5})?$/;

export function parseDuration(text: string): number {
  const m = DURATION.exec(text);
  if (text === "" || m === null) {
    throw new Ds9Error("duration", `"${text}" is not a duration: use forms like 90s, 30m, 2h or 1h30m`);
  }
  return (Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 1000;
}

export function normalizeHost(text: string): string {
  if (text === "**") return text;
  const host = text.toLowerCase();
  if (!HOST.test(host)) {
    throw new Ds9Error("host", `"${text}" is not a host: use a name like example.org or example.org:8080, with no scheme, path or spaces`);
  }
  return host.includes(":") ? host : `${host}:443`;
}

export const EVERY_HOST = '"**" allows every host. Leave off --restricted for an open sandbox';

// A host for an allow list: a normal host, but never one that stands for every host.
export function allowHost(text: string): string {
  const host = normalizeHost(text);
  const name = hostName(host);
  if (name === "*" || name === "**") throw new Ds9Error("host", EVERY_HOST);
  return host;
}

// The names a glob in an allow entry is tried against: if it would match one, it could reach the laptop.
const LAPTOP_NAMES = ["localhost", "host.docker.internal"];

// True when an allow entry, with or without its port, could reach the laptop: localhost and its sub-names, docker.internal
// and its sub-names, a loopback address, or a glob that would match localhost or host.docker.internal. Trailing dots and
// case don't count.
export function isLaptop(entry: string): boolean {
  const text = entry.toLowerCase();
  const bracketed = /^\[([^\]]*)\](?::\d+)?$/.exec(text);
  const bare = bracketed !== null ? bracketed[1]! : (text.match(/:/g) ?? []).length > 1 ? text : hostName(text);
  const name = bare.replace(/\.+$/, "");
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  if (name === "docker.internal" || name.endsWith(".docker.internal")) return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(name) || name === "0.0.0.0" || name === "::1" || name === "::") return true;
  if (name.includes("*")) {
    const glob = new RegExp(`^${name.split("*").map(p => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    return LAPTOP_NAMES.some(n => glob.test(n));
  }
  return false;
}

export function hostName(entry: string): string {
  const i = entry.lastIndexOf(":");
  return i === -1 ? entry : entry.slice(0, i);
}
