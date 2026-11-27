import { hostName } from "./units.ts";
import type { NetworkEntry } from "./types.ts";

export function mergeEntries(raw: { host: string; count: number; reason?: string }[]): NetworkEntry[] {
  const groups = new Map<string, { port?: string; count: number; reason?: string }>();
  for (const r of raw) {
    const name = hostName(r.host);
    if (name.startsWith("_") || name.endsWith(".docker.internal")) continue;
    let g = groups.get(name);
    if (g === undefined) { g = { count: 0 }; groups.set(name, g); }
    g.count += r.count;
    if (g.reason === undefined && r.reason !== undefined) g.reason = r.reason;
    if (g.port === undefined && r.host.length > name.length) g.port = r.host.slice(name.length + 1);
  }
  return [...groups.entries()]
    .map(([name, g]): NetworkEntry => {
      const e: NetworkEntry = { host: g.port === undefined ? name : `${name}:${g.port}`, count: g.count };
      if (g.reason !== undefined) e.reason = g.reason;
      return e;
    })
    .sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
}

export function newlyBlocked(before: NetworkEntry[], after: NetworkEntry[]): NetworkEntry[] {
  const was = new Map(before.map(e => [e.host, e.count]));
  const out: NetworkEntry[] = [];
  for (const e of after) {
    const diff = e.count - (was.get(e.host) ?? 0);
    if (diff <= 0) continue;
    const n: NetworkEntry = { host: e.host, count: diff };
    if (e.reason !== undefined) n.reason = e.reason;
    out.push(n);
  }
  return out;
}
