import { test } from "node:test";
import assert from "node:assert/strict";
import { hostName, isLaptop, normalizeHost, parseDuration } from "../src/units.ts";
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

// Entries as allowHost gives them, with a port. True: the entry could reach the laptop.
const LAPTOP_TABLE: [string, boolean][] = [
  ["localhost:443", true], ["LocalHost:3000", true], ["localhost.:443", true], ["app.localhost:443", true],
  ["host.docker.internal:5432", true], ["host.docker.internal.:5432", true], ["gateway.docker.internal:443", true],
  ["docker.internal:443", true], ["a.b.docker.internal..:443", true],
  ["127.0.0.1:8080", true], ["127.1.2.3:443", true], ["0.0.0.0:443", true], ["::1", true], ["[::1]:443", true],
  ["*:443", true], ["local*:443", true], ["*.internal:443", true], ["host.*:443", true], ["*host:443", true], ["*.docker.internal:443", true],
  ["example.com:443", false], ["*.example.com:443", false], ["mylocalhost.com:443", false], ["docker.internal.example.com:443", false],
  ["notdocker.internal:443", false], ["127.example.com:443", false], ["10.0.0.1:443", false], ["pypi.org:443", false],
];
for (const [entry, laptop] of LAPTOP_TABLE) {
  test(`isLaptop ${entry} is ${laptop}`, () => assert.equal(isLaptop(entry), laptop));
}
