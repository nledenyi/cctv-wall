"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { frigateOriginFor, withOrigin, hostOf } = require("./origin");

test("a socket to the configured Frigate gets Frigate's own origin", () => {
  assert.equal(
    frigateOriginFor("ws://frigate.example:5000/ws", "frigate.example:5000"),
    "http://frigate.example:5000",
  );
  assert.equal(
    frigateOriginFor(
      "ws://10.0.0.5:5000/live/mse/api/ws?src=birdseye",
      "10.0.0.5:5000",
    ),
    "http://10.0.0.5:5000",
  );
});

test("TLS sockets get an https origin", () => {
  assert.equal(
    frigateOriginFor("wss://frigate.example:8971/ws", "frigate.example:8971"),
    "https://frigate.example:8971",
  );
});

test("the port of the setting does not have to match the socket's", () => {
  // Frigate compares host names only; a setting without a port still matches
  assert.equal(
    frigateOriginFor("ws://frigate.example:5000/ws", "frigate.example"),
    "http://frigate.example:5000",
  );
});

test("host names compare without regard to case", () => {
  assert.equal(
    frigateOriginFor("ws://Frigate.Example:5000/ws", "FRIGATE.example:5000"),
    "http://frigate.example:5000",
  );
});

test("any other host is left alone", () => {
  assert.equal(
    frigateOriginFor("ws://elsewhere.example:5000/ws", "frigate.example:5000"),
    null,
  );
  // a host that merely starts with the configured one is a different host
  assert.equal(
    frigateOriginFor("ws://frigate.example.evil:5000/ws", "frigate.example"),
    null,
  );
});

test("only WebSocket URLs are touched", () => {
  assert.equal(
    frigateOriginFor("http://frigate.example:5000/api/config", "frigate.example"),
    null,
  );
});

test("no configured host or a broken URL changes nothing", () => {
  assert.equal(frigateOriginFor("ws://frigate.example:5000/ws", ""), null);
  assert.equal(frigateOriginFor("ws://frigate.example:5000/ws", undefined), null);
  assert.equal(frigateOriginFor("not a url", "frigate.example"), null);
});

test("hostOf strips ports, keeps IPv6 brackets", () => {
  assert.equal(hostOf("Frigate.Example:5000"), "frigate.example");
  assert.equal(hostOf("10.0.0.5"), "10.0.0.5");
  assert.equal(hostOf("[fd00::5]:5000"), "[fd00::5]");
});

test("withOrigin replaces an Origin in any letter case", () => {
  assert.deepEqual(
    withOrigin({ origin: "file://", "User-Agent": "x" }, "http://frigate.example:5000"),
    { "User-Agent": "x", Origin: "http://frigate.example:5000" },
  );
  assert.deepEqual(withOrigin({}, "http://a.example"), { Origin: "http://a.example" });
});
