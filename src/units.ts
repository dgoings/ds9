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

export function hostName(entry: string): string {
  const i = entry.lastIndexOf(":");
  return i === -1 ? entry : entry.slice(0, i);
}
