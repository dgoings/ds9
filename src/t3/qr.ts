// A small QR code encoder: byte mode, error correction level L, versions 1-10.
//
// Enough for a pairing URL (about 100 bytes, version 5). `encode` returns the
// module matrix (true is dark) and `render` draws it for a terminal.
// Tested against matrices made by the Python `qrcode` library.

type Matrix = boolean[][];

const MAX_VERSION = 10;

// Level L, versions 1-10: [data codewords per block, ec codewords per block,
// blocks of that size, blocks one codeword bigger].
const BLOCKS: Record<number, [number, number, number, number]> = {
  1: [19, 7, 1, 0],
  2: [34, 10, 1, 0],
  3: [55, 15, 1, 0],
  4: [80, 20, 1, 0],
  5: [108, 26, 1, 0],
  6: [68, 18, 2, 0],
  7: [78, 20, 2, 0],
  8: [97, 24, 2, 0],
  9: [116, 30, 2, 0],
  10: [68, 18, 2, 2],
};

// Alignment pattern centers (rows and columns), versions 2-10.
const ALIGNMENT: Record<number, number[]> = {
  2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
  7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
};

const FORMAT_L = 0b01;
const PAD = [0xec, 0x11] as const;

/** The QR symbol for `data` (no quiet zone). `mask` is 0-7; left out, it picks the one with the lowest penalty score. */
export function encode(data: Uint8Array, mask?: number): Matrix {
  if (mask !== undefined && !(Number.isInteger(mask) && mask >= 0 && mask <= 7)) {
    throw new Error(`mask must be 0-7, not ${mask}`);
  }
  const version = pickVersion(data.length);
  const codewords = interleave(dataCodewords(data, version), version);
  const size = 17 + 4 * version;
  const [modules, isFunction] = functionPatterns(version);
  place(modules, isFunction, codewords, size);
  if (mask !== undefined) return finish(modules, isFunction, mask);
  let best: Matrix | undefined;
  let bestScore = 0;
  for (let candidate = 0; candidate < 8; candidate++) {
    const matrix = finish(modules, isFunction, candidate);
    const score = penalty(matrix);
    if (best === undefined || score < bestScore) {
      best = matrix;
      bestScore = score;
    }
  }
  return best as Matrix;
}

/**
 * Terminal text for `matrix` with a 4-module quiet zone. Two module rows share
 * one line of half blocks, so the code is about square. With `color` the colors
 * are set explicitly (black on white), so it scans on dark and light terminals
 * alike. Without it the text has no escape codes: dark modules are block
 * characters and light ones spaces, for a place that draws them on its own
 * background (a chat's code block).
 */
export function render(matrix: Matrix, color: boolean = true): string {
  const quiet = 4;
  const width = matrix.length + 2 * quiet;
  const blank = (): boolean[] => new Array<boolean>(width).fill(false);
  const pad = new Array<boolean>(quiet).fill(false);
  const grid: boolean[][] = [];
  for (let i = 0; i < quiet; i++) grid.push(blank());
  for (const row of matrix) grid.push([...pad, ...row, ...pad]);
  for (let i = 0; i < quiet; i++) grid.push(blank());
  if (grid.length % 2) grid.push(blank());
  const lines: string[] = [];
  for (let y = 0; y < grid.length; y += 2) {
    const top = grid[y] as boolean[];
    const bottom = grid[y + 1] as boolean[];
    let row = "";
    for (let x = 0; x < width; x++) {
      row += top[x] ? (bottom[x] ? "█" : "▀") : (bottom[x] ? "▄" : " ");
    }
    lines.push(color ? "\x1b[30;47m" + row + "\x1b[0m" : row);
  }
  return lines.join("\n");
}

// -- data ----------------------------------------------------------------

function capacity(version: number): number {
  const [perBlock, , small, large] = BLOCKS[version] as [number, number, number, number];
  const codewords = perBlock * small + (perBlock + 1) * large;
  const headerBits = 4 + (version <= 9 ? 8 : 16);
  return Math.floor((codewords * 8 - headerBits) / 8);
}

function pickVersion(length: number): number {
  for (let version = 1; version <= MAX_VERSION; version++) {
    if (length <= capacity(version)) return version;
  }
  throw new Error(`${length} bytes do not fit in a version ${MAX_VERSION} QR code (the limit is ${capacity(MAX_VERSION)})`);
}

function dataCodewords(data: Uint8Array, version: number): number[] {
  const [perBlock, , small, large] = BLOCKS[version] as [number, number, number, number];
  const total = perBlock * small + (perBlock + 1) * large;
  const bits: number[] = [];
  const put = (value: number, count: number): void => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  put(0b0100, 4); // byte mode
  put(data.length, version <= 9 ? 8 : 16);
  for (const byte of data) put(byte, 8);
  const terminator = Math.min(4, total * 8 - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0;
    for (let j = 0; j < 8; j++) value = (value << 1) | (bits[i + j] as number);
    out.push(value);
  }
  let pad = 0;
  while (out.length < total) {
    out.push(PAD[pad % 2] as number);
    pad++;
  }
  return out;
}

function interleave(data: number[], version: number): number[] {
  const [perBlock, ecCount, small, large] = BLOCKS[version] as [number, number, number, number];
  const sizes = [...new Array<number>(small).fill(perBlock), ...new Array<number>(large).fill(perBlock + 1)];
  const blocks: number[][] = [];
  let start = 0;
  for (const n of sizes) {
    blocks.push(data.slice(start, start + n));
    start += n;
  }
  const ecs = blocks.map(block => reedSolomon(block, ecCount));
  const out: number[] = [];
  for (let i = 0; i < Math.max(...sizes); i++) {
    for (const block of blocks) if (i < block.length) out.push(block[i] as number);
  }
  for (let i = 0; i < ecCount; i++) {
    for (const ec of ecs) out.push(ec[i] as number);
  }
  return out;
}

// GF(256) with x^8 + x^4 + x^3 + x^2 + 1.
const EXP = new Array<number>(512).fill(0);
const LOG = new Array<number>(256).fill(0);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255] as number;
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : (EXP[(LOG[a] as number) + (LOG[b] as number)] as number);
}

function generator(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    poly.forEach((coef, j) => {
      next[j] = (next[j] as number) ^ coef;
      next[j + 1] = (next[j + 1] as number) ^ gfMul(coef, EXP[i] as number);
    });
    poly = next;
  }
  return poly;
}

/** The `degree` error-correction codewords for `block`. */
function reedSolomon(block: number[], degree: number): number[] {
  const gen = generator(degree);
  let remainder = new Array<number>(degree).fill(0);
  for (const byte of block) {
    const factor = byte ^ (remainder[0] as number);
    remainder = [...remainder.slice(1), 0];
    for (let i = 0; i < degree; i++) {
      remainder[i] = (remainder[i] as number) ^ gfMul(gen[i + 1] as number, factor);
    }
  }
  return remainder;
}

// -- the matrix ------------------------------------------------------------

const grid = (size: number): Matrix => Array.from({ length: size }, () => new Array<boolean>(size).fill(false));

function functionPatterns(version: number): [Matrix, Matrix] {
  const size = 17 + 4 * version;
  const modules = grid(size);
  const isFunction = grid(size);
  const put = (x: number, y: number, dark: boolean): void => {
    (modules[y] as boolean[])[x] = dark;
    (isFunction[y] as boolean[])[x] = true;
  };
  for (let i = 0; i < size; i++) { // timing patterns
    put(6, i, i % 2 === 0);
    put(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) { // finders and separators
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) {
          const ring = Math.max(Math.abs(dx), Math.abs(dy));
          put(x, y, ring !== 2 && ring !== 4);
        }
      }
    }
  }
  const centers = ALIGNMENT[version] ?? [];
  const last = centers[centers.length - 1] as number;
  for (const cy of centers) {
    for (const cx of centers) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === last) || (cx === last && cy === 6)) {
        continue; // these would overlap a finder
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          put(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  drawFormat(modules, isFunction, size, 0); // reserve the format areas
  if (version >= 7) drawVersion(modules, isFunction, version, size);
  return [modules, isFunction];
}

function drawFormat(modules: Matrix, isFunction: Matrix, size: number, mask: number): void {
  const data = (FORMAT_L << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const put = (x: number, y: number, i: number): void => {
    (modules[y] as boolean[])[x] = Boolean((bits >> i) & 1);
    (isFunction[y] as boolean[])[x] = true;
  };
  for (let i = 0; i < 6; i++) put(8, i, i);
  put(8, 7, 6);
  put(8, 8, 7);
  put(7, 8, 8);
  for (let i = 9; i < 15; i++) put(14 - i, 8, i);
  for (let i = 0; i < 8; i++) put(size - 1 - i, 8, i);
  for (let i = 8; i < 15; i++) put(8, size - 15 + i, i);
  (modules[size - 8] as boolean[])[8] = true; // the always-dark module
  (isFunction[size - 8] as boolean[])[8] = true;
}

function drawVersion(modules: Matrix, isFunction: Matrix, version: number, size: number): void {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
  const bits = (version << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const dark = Boolean((bits >> i) & 1);
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    (modules[b] as boolean[])[a] = dark;
    (modules[a] as boolean[])[b] = dark;
    (isFunction[b] as boolean[])[a] = true;
    (isFunction[a] as boolean[])[b] = true;
  }
}

/** Zigzag the data bits up and down column pairs, right to left. */
function place(modules: Matrix, isFunction: Matrix, codewords: number[], size: number): void {
  const total = codewords.length * 8;
  let i = 0;
  let right = size - 1;
  while (right >= 1) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert;
      for (const x of [right, right - 1]) {
        if (!(isFunction[y] as boolean[])[x] && i < total) {
          (modules[y] as boolean[])[x] = Boolean(((codewords[i >> 3] as number) >> (7 - (i & 7))) & 1);
          i++;
        }
      }
    }
    right -= 2;
  }
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => ((x + y) % 2 + ((x * y) % 3)) % 2 === 0,
];

/** A copy of `modules` with `mask` applied to the data and its format bits. */
function finish(modules: Matrix, isFunction: Matrix, mask: number): Matrix {
  const size = modules.length;
  const rule = MASKS[mask] as (x: number, y: number) => boolean;
  const out = modules.map((row, y) =>
    row.map((dark, x) => dark !== (!(isFunction[y] as boolean[])[x] && rule(x, y))));
  const scratch = isFunction.map(row => row.slice());
  drawFormat(out, scratch, size, mask);
  return out;
}

// -- choosing a mask -------------------------------------------------------

const FINDER_LIKE: [boolean[], boolean[]] = [
  [true, false, true, true, true, false, true, false, false, false, false],
  [false, false, false, false, true, false, true, true, true, false, true],
];

const sameBits = (a: boolean[], b: boolean[]): boolean => a.every((v, i) => v === b[i]);

/** The standard four-rule penalty score (lower is better). */
export function penalty(matrix: Matrix): number {
  const size = matrix.length;
  const lines: boolean[][] = [
    ...matrix.map(row => row.slice()),
    ...Array.from({ length: size }, (_, x) => matrix.map(row => row[x] as boolean)),
  ];
  let score = 0;
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) {
        run++;
        continue;
      }
      if (run >= 5) score += 3 + run - 5;
      run = 1;
    }
    for (let i = 0; i < size - 10; i++) {
      const window = line.slice(i, i + 11);
      if (sameBits(window, FINDER_LIKE[0]) || sameBits(window, FINDER_LIKE[1])) score += 40;
    }
  }
  for (let y = 0; y < size - 1; y++) {
    const row = matrix[y] as boolean[];
    const next = matrix[y + 1] as boolean[];
    for (let x = 0; x < size - 1; x++) {
      if (row[x] === row[x + 1] && row[x] === next[x] && row[x] === next[x + 1]) score += 3;
    }
  }
  let dark = 0;
  for (const row of matrix) for (const cell of row) if (cell) dark++;
  const percent = Math.floor((dark * 100) / (size * size));
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}
