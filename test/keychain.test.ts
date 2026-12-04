import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProcOptions, Runner } from "../src/proc.ts";
import { itemAccount, storeItem } from "../src/keychain.ts";

const TOKEN = "dckr_pat_secretvalue0123456789";
let calls: { argv: string[]; opts?: ProcOptions }[] = [];
const recording = (answer: (argv: string[], opts?: ProcOptions) => { code: number; stdout: string; stderr: string }): Runner =>
  async (argv, opts) => { calls.push(opts === undefined ? { argv } : { argv, opts }); return answer(argv, opts); };

test("a failed store names the item and takes the value out of what security said", async () => {
  calls = [];
  const runner = recording(() => ({ code: 1, stdout: "", stderr: `security: SecKeychainItemCreateFromContent (${TOKEN}): The user name or passphrase you entered is not correct.\n` }));
  await assert.rejects(storeItem(runner, "ds9-docker-pat", "ann", TOKEN), (e: Error) => {
    assert.equal(e.message.includes(TOKEN), false, e.message);
    assert.match(e.message, /<redacted>/);
    assert.match(e.message, /ds9-docker-pat/);
    assert.match(e.message, /exited 1/);
    return true;
  });
  for (const c of calls) assert.equal(c.argv.some(a => a.includes(TOKEN)), false);
});

test("a failed store with the value only on stdout is redacted too", async () => {
  const runner = recording(() => ({ code: 2, stdout: `add-generic-password ... -w "${TOKEN}"\nerror\n`, stderr: "" }));
  await assert.rejects(storeItem(runner, "ds9-docker-pat", "ann", TOKEN), (e: Error) => {
    assert.equal(e.message.includes(TOKEN), false, e.message);
    return true;
  });
});

test("a runner that throws gives a message with no value in it", async () => {
  const runner: Runner = async () => { throw new Error(`spawn failed with input ${TOKEN}`); };
  await assert.rejects(storeItem(runner, "ds9-docker-pat", "ann", TOKEN), (e: Error) => {
    assert.equal(e.message.includes(TOKEN), false, e.message);
    assert.match(e.message, /could not run security to store ds9-docker-pat/);
    return true;
  });
});

test("an item name or value that can't be quoted safely is refused before security runs", async () => {
  calls = [];
  const runner = recording(() => ({ code: 0, stdout: "", stderr: "" }));
  await assert.rejects(storeItem(runner, "bad\" name", "ann", TOKEN), /can't store a keychain item named/);
  await assert.rejects(storeItem(runner, "ds9-docker-pat", "ann", "has space"), /characters DS9 can't store/);
  assert.deepEqual(calls, []);
});

test("an account that can't be quoted is stored as ds9", async () => {
  calls = [];
  const runner = recording(() => ({ code: 0, stdout: "", stderr: "" }));
  await storeItem(runner, "ds9-docker-pat", "ann smith", TOKEN);
  assert.match(String(calls[0]?.opts?.input), /-a "ds9"/);
});

test("itemAccount reads the account from the item's attributes, and is undefined for a missing item", async () => {
  const attrs = `keychain: "/Users/x/Library/Keychains/login.keychain-db"\nclass: "genp"\nattributes:\n    "acct"<blob>="ann-old"\n    "svce"<blob>="ds9-docker-pat"\n`;
  const there = recording(argv => argv.includes("-w") ? { code: 0, stdout: TOKEN, stderr: "" } : { code: 0, stdout: attrs, stderr: "" });
  assert.equal(await itemAccount(there, "ds9-docker-pat"), "ann-old");
  const missing = recording(() => ({ code: 44, stdout: "", stderr: "The specified item could not be found in the keychain." }));
  assert.equal(await itemAccount(missing, "ds9-docker-pat"), undefined);
  // An account in hex, or none, is there but unnamed.
  const hex = recording(() => ({ code: 0, stdout: `attributes:\n    "acct"<blob>=0x616E6E20\n`, stderr: "" }));
  assert.equal(await itemAccount(hex, "ds9-docker-pat"), "");
});
