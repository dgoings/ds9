import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeEntries, newlyBlocked } from "../src/netlog.ts";

test("mergeEntries groups a host's DNS and connect entries", () => assert.deepEqual(
  mergeEntries([{ host: "example.org", count: 8, reason: "deny" }, { host: "example.org:443", count: 1 }, { host: "_http._tcp.deb.debian.org", count: 1 }, { host: "mcp-gateway.docker.internal", count: 16 }, { host: "a.io:80", count: 2 }]),
  [{ host: "a.io:80", count: 2 }, { host: "example.org:443", count: 9, reason: "deny" }]));
test("newlyBlocked reports only what rose", () => assert.deepEqual(
  newlyBlocked([{ host: "a.io:443", count: 2 }, { host: "b.io:443", count: 1 }], [{ host: "a.io:443", count: 5, reason: "deny" }, { host: "b.io:443", count: 1 }, { host: "c.io:443", count: 1 }]),
  [{ host: "a.io:443", count: 3, reason: "deny" }, { host: "c.io:443", count: 1 }]));
