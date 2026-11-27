import { test } from "node:test";
import assert from "node:assert/strict";
import { hostName, normalizeHost, parseDuration } from "../src/units.ts";
import { Ds9Error } from "../src/errors.ts";

test("parseDuration", () => {
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("30m"), 1_800_000);
  assert.equal(parseDuration("2h"), 7_200_000);
  assert.equal(parseDuration("1h30m"), 5_400_000);
});
for (const bad of ["", "8", "h", "1d", "-1h", "1.5h"])
  test(`parseDuration rejects "${bad}"`, () => assert.throws(() => parseDuration(bad), (e: Ds9Error) => e.step === "duration"));
test("normalizeHost", () => {
  assert.equal(normalizeHost("**"), "**");
  assert.equal(normalizeHost("Example.ORG"), "example.org:443");
  assert.equal(normalizeHost("h.io:8080"), "h.io:8080");
  assert.equal(normalizeHost("*.npmjs.org"), "*.npmjs.org:443");
});
for (const bad of ["", "https://example.org", "example.org/x", "a b", "h:port"])
  test(`normalizeHost rejects "${bad}"`, () => assert.throws(() => normalizeHost(bad), (e: Ds9Error) => e.step === "host"));
test("hostName", () => {
  assert.equal(hostName("example.org:443"), "example.org");
  assert.equal(hostName("example.org"), "example.org");
});
