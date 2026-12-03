import { test } from "node:test";
import assert from "node:assert/strict";
import { Ds9Error, createDs9 } from "../src/index.ts";
import { createCloud, Ds9Error as CloudDs9Error } from "../src/cloud/index.ts";
import { readFileSync } from "node:fs";
import * as tailnet from "../src/tailnet/index.ts";
import * as t3 from "../src/t3/index.ts";

test("both entry points export their functions and the same Ds9Error", () => {
  assert.notEqual(createDs9, undefined);
  assert.notEqual(createCloud, undefined);
  assert.notEqual(Ds9Error, undefined);
  assert.notEqual(CloudDs9Error, undefined);
  assert.equal(Ds9Error, CloudDs9Error);
});

test("the tailnet entry exports the layer, serve, the API and the credentials reader", () => {
  assert.deepEqual(Object.keys(tailnet).sort(), ["TailscaleApi", "serve", "tailnetLayer", "tailscaleCredentials"]);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.exports["./tailnet"], "./dist/tailnet/index.js");
});

test("the t3 entry exports the layer, the CLI, link, pair and the QR encoder", () => {
  assert.deepEqual(Object.keys(t3).sort(), ["T3", "checkServerToken", "encode", "giveServerToken", "link", "pair", "render", "t3Cli", "t3Layer", "workerUrl"]);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.exports["./t3"], "./dist/t3/index.js");
});
