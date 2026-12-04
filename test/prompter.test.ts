import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { SetupInterrupted, terminalPrompter } from "../src/cli/setup.ts";

// A terminal, as the prompter sees it: what is typed arrives in chunks, and raw mode is a flag.
class FakeTty extends PassThrough {
  isTTY = true;
  isRaw = false;
  setRawMode(mode: boolean): this { this.isRaw = mode; return this; }
}
const terminal = () => {
  const input = new FakeTty();
  let shown = "";
  const output = { write: (s: string) => { shown += s; return true; } };
  const prompt = terminalPrompter(input, output);
  return { input, prompt, shown: () => shown };
};
const tick = () => new Promise<void>(done => setImmediate(done));

test("a username and token pasted in one chunk answer the two prompts, and the token isn't shown", async () => {
  const t = terminal();
  t.input.write("u\rtok\r");
  assert.equal(await t.prompt.line("Username: "), "u");
  assert.equal(await t.prompt.secret("Token: "), "tok");
  t.prompt.close?.();
  assert.match(t.shown(), /Username: u\n/);
  assert.match(t.shown(), /Token: \n/);
  assert.equal(t.shown().includes("tok"), false);
  assert.equal(t.input.isRaw, false);
});

test("lines typed after the prompt is shown are echoed; a secret's are not", async () => {
  const t = terminal();
  const name = t.prompt.line("Name: ");
  await tick();
  t.input.write("an");
  t.input.write("n\r");
  assert.equal(await name, "ann");
  const secret = t.prompt.secret("Secret: ");
  await tick();
  t.input.write("s3cr");
  t.input.write("et\r\n");
  assert.equal(await secret, "s3cret");
  t.prompt.close?.();
  assert.equal(t.shown().includes("s3cr"), false);
  assert.match(t.shown(), /Name: ann\n/);
});

test("a CRLF counts as one line end", async () => {
  const t = terminal();
  t.input.write("a\r\nb\r\n");
  assert.equal(await t.prompt.line("1: "), "a");
  assert.equal(await t.prompt.line("2: "), "b");
  t.prompt.close?.();
});

test("backspace takes out the last character", async () => {
  const t = terminal();
  t.input.write("abx\u007fc\r");
  assert.equal(await t.prompt.secret("S: "), "abc");
  t.prompt.close?.();
});

test("arrow keys, other escape sequences and bracketed-paste markers never reach a secret", async () => {
  const t = terminal();
  t.input.write("\u001b[200~tok\u001b[201~\u001b[A\u001b[1;5D\u001bOBen\u001b\r");
  assert.equal(await t.prompt.secret("S: "), "token");
  t.prompt.close?.();
});

test("an escape sequence split across chunks is still dropped", async () => {
  const t = terminal();
  const s = t.prompt.secret("S: ");
  await tick();
  t.input.write("ab\u001b");
  await tick();
  t.input.write("[");
  await tick();
  t.input.write("Acd\r");
  assert.equal(await s, "abcd");
  t.prompt.close?.();
});

test("Ctrl-C at a line prompt stops setup", async () => {
  const t = terminal();
  const answer = t.prompt.line("Press Enter: ");
  await tick();
  t.input.write("\u0003");
  await assert.rejects(answer, SetupInterrupted);
  assert.equal(t.input.isRaw, false);
});

test("Ctrl-C at a secret prompt stops setup", async () => {
  const t = terminal();
  t.input.write("abc\u0003");
  await assert.rejects(t.prompt.secret("S: "), SetupInterrupted);
});

test("Ctrl-D on an empty line is no answer, and setup goes on", async () => {
  const t = terminal();
  t.input.write("\u0004");
  assert.equal(await t.prompt.line("Q: "), undefined);
  t.input.write("next\r");
  assert.equal(await t.prompt.line("Q: "), "next");
  t.prompt.close?.();
});

test("the end of input answers every prompt after it with nothing", async () => {
  const t = terminal();
  t.input.end("last\r");
  assert.equal(await t.prompt.line("1: "), "last");
  assert.equal(await t.prompt.secret("2: "), undefined);
  assert.equal(await t.prompt.line("3: "), undefined);
  t.prompt.close?.();
});

test("the terminal is left as it was found, and raw mode is only on while the session reads", async () => {
  const t = terminal();
  assert.equal(t.input.isRaw, false);
  const a = t.prompt.line("Q: ");
  await tick();
  assert.equal(t.input.isRaw, true);
  t.input.write("x\r");
  await a;
  t.prompt.close?.();
  assert.equal(t.input.isRaw, false);
});

test("pause hands the terminal back until the next question, so a program run in between has it", async () => {
  const t = terminal();
  const a = t.prompt.line("Q: ");
  await tick();
  t.input.write("y\r");
  assert.equal(await a, "y");
  t.prompt.pause?.();
  assert.equal(t.input.isRaw, false);
  assert.equal(t.input.listenerCount("data"), 0);
  const b = t.prompt.line("Again: ");
  await tick();
  assert.equal(t.input.isRaw, true);
  t.input.write("z\r");
  assert.equal(await b, "z");
  t.prompt.close?.();
  assert.equal(t.input.isRaw, false);
});
