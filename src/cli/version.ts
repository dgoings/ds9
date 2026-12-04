import { readFileSync } from "node:fs";

// The version in package.json, which sits two folders up from here in a checkout and in a release tarball alike.
export function ds9Version(): string {
  const text = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  return (JSON.parse(text) as { version: string }).version;
}
