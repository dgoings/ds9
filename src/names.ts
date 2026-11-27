import { Ds9Error } from "./errors.ts";

const NAME = /^ds9-[a-z0-9]([a-z0-9-]{0,33}[a-z0-9])?$/;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function validateName(name: string): void {
  if (!NAME.test(name)) {
    throw new Ds9Error("name", `"${name}" is not a valid sandbox name: use "ds9-" then lowercase letters, digits and "-", at most 39 characters, not ending in "-"`);
  }
}

export function slug(text: string): string {
  const s = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28).replace(/-+$/g, "");
  return s === "" ? "box" : s;
}

// Five characters: the Python ds9 sweep acts on names that end in -<4 letters or digits>, and leaves these alone.
function randomSuffix(): string {
  let out = "";
  for (let i = 0; i < 5; i++) out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return out;
}

export function generateName(base: string, taken: ReadonlySet<string>, random: () => string = randomSuffix): string {
  const prefix = `ds9-${slug(base)}-`;
  for (let i = 0; i < 50; i++) {
    const name = prefix + random();
    if (!taken.has(name)) return name;
  }
  throw new Ds9Error("name", `could not find a free name starting with ${prefix} after 50 tries`);
}
