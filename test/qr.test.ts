import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encode, render, penalty } from "../src/t3/qr.ts";

const fixture = (name: string): { data: Uint8Array; mask: number; matrix: boolean[][] } => {
  const header = new Map<string, string>();
  const matrix: boolean[][] = [];
  for (const line of readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").split("\n")) {
    if (line.startsWith("# ")) {
      const i = line.indexOf(": ");
      header.set(line.slice(2, i), line.slice(i + 2));
    } else if (line) {
      matrix.push([...line].map(c => c === "1"));
    }
  }
  return { data: new TextEncoder().encode(header.get("data")), mask: Number(header.get("mask")), matrix };
};
const bytes = (text: string, n = 1): Uint8Array => new TextEncoder().encode(text.repeat(n));
const stripEscapes = (s: string): string => s.replaceAll("\x1b[30;47m", "").replaceAll("\x1b[0m", "");
const GLYPHS = new Map([["1,1", "█"], ["1,0", "▀"], ["0,1", "▄"], ["0,0", " "]]);

const check = (name: string): void => {
  const { data, mask, matrix } = fixture(name);
  assert.deepEqual(encode(data, mask), matrix);
};

test("a pairing length URL with mask 0 matches the reference", () => {
  const { data, matrix } = fixture("qr_pairing_m0.txt");
  assert.ok(new TextDecoder().decode(data).startsWith("https://ds9-workbook-ab12.tailxxxxxx.ts.net/pair#token="));
  assert.equal(data.length, 98);
  assert.equal(matrix.length, 37);
  check("qr_pairing_m0.txt");
});

test("a pairing length URL with mask 5 matches the reference", () => check("qr_pairing_m5.txt"));
test("version 10 has blocks of two sizes and version info", () => check("qr_v10_m2.txt"));
test("version 1 matches the reference", () => check("qr_v1_m1.txt"));

test("the smallest version that fits is chosen", () => {
  const cases: [number, number][] = [[1, 1], [17, 1], [18, 2], [32, 2], [33, 3], [53, 3], [54, 4], [78, 4], [79, 5],
    [106, 5], [107, 6], [134, 6], [135, 7], [154, 7], [155, 8], [192, 8], [193, 9], [230, 9], [231, 10], [271, 10]];
  for (const [length, version] of cases) {
    assert.equal(encode(bytes("x", length)).length, 17 + 4 * version, String(length));
  }
});

test("more than 271 bytes is an error", () => {
  assert.throws(() => encode(bytes("x", 272)),
    new Error("272 bytes do not fit in a version 10 QR code (the limit is 271)"));
});

test("an automatic mask gives a square matrix with the fixed patterns", () => {
  const { data } = fixture("qr_pairing_m0.txt");
  const matrix = encode(data);
  assert.equal(matrix.length, 37);
  assert.ok(matrix.every(row => row.length === 37));
  const solid = Array<boolean>(7).fill(true);
  const second = [true, false, false, false, false, false, true];
  const third = [true, false, true, true, true, false, true];
  for (const [x, y] of [[0, 0], [30, 0], [0, 30]] as const) {
    assert.deepEqual(matrix[y]!.slice(x, x + 7), solid);
    assert.deepEqual(matrix[y + 6]!.slice(x, x + 7), solid);
    assert.deepEqual(matrix[y + 1]!.slice(x, x + 7), second);
    assert.deepEqual(matrix[y + 2]!.slice(x, x + 7), third);
  }
  for (let i = 8; i < 29; i++) assert.equal(matrix[6]![i], i % 2 === 0);
  assert.equal(matrix[4 * 5 + 9]![8], true);
});

test("an automatic mask picks the lowest penalty", () => {
  const { data } = fixture("qr_pairing_m0.txt");
  const scores = [0, 1, 2, 3, 4, 5, 6, 7].map(m => penalty(encode(data, m)));
  assert.equal(penalty(encode(data)), Math.min(...scores));
});

test("a mask outside 0-7 is an error", () => {
  for (const mask of [-1, 8]) {
    assert.throws(() => encode(bytes("x"), mask), new Error(`mask must be 0-7, not ${mask}`));
  }
});

test("render has a quiet zone and half blocks", () => {
  const matrix = encode(bytes("HELLO"));
  const lines = stripEscapes(render(matrix)).split("\n");
  const size = matrix.length;
  const width = size + 8;
  assert.ok(lines.every(line => line.length === width));
  assert.equal(lines.length, Math.floor((size + 8 + 1) / 2));
  assert.equal(lines[0], " ".repeat(width));
  assert.equal(lines[1], " ".repeat(width));
  assert.ok(lines[2]!.startsWith("    ") && lines[2]!.endsWith("    "));
  const expected = matrix[0]!.map((a, i) => GLYPHS.get(`${Number(a)},${Number(matrix[1]![i])}`)).join("");
  assert.equal(lines[2]!.slice(4, 4 + size), expected);
});

test("render sets its colors on every line", () => {
  for (const line of render(encode(bytes("HELLO"))).split("\n")) {
    assert.ok(line.startsWith("\x1b[30;47m"));
    assert.ok(line.endsWith("\x1b[0m"));
  }
});

test("color false is plain text with no escapes", () => {
  const matrix = encode(bytes("HELLO"));
  const plain = render(matrix, false);
  assert.ok(!plain.includes("\x1b"));
  const colored = render(matrix);
  assert.equal(plain, stripEscapes(colored));
  assert.equal(render(matrix, true), colored);
  const lines = plain.split("\n");
  assert.equal(lines[0], " ".repeat(matrix.length + 8));
  assert.ok([...lines.join("")].every(c => " █▀▄".includes(c)));
});
