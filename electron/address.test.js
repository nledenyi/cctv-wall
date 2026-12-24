"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { parseAddress, addressProblem } = require("./address");

const parts = (value) => {
  const { secure, hostname, port, basePath } = parseAddress(value);
  return [secure, hostname, port, basePath];
};

test("an address is read the same however it is written", () => {
  assert.deepEqual(parts("nas:5000"), [false, "nas", 5000, ""]);
  assert.deepEqual(parts("WSS://NAS:8971/"), [true, "nas", 8971, ""]);
  assert.deepEqual(parts("https://nas/frigate/"), [true, "nas", 443, "/frigate"]);
  assert.deepEqual(parts("wss://[fd00::5]:8971"), [true, "[fd00::5]", 8971, ""]);
});

test("the default port is left out of host, as a URL would", () => {
  assert.equal(parseAddress("wss://nas:443").host, "nas");
  assert.equal(parseAddress("wss://nas:8971").host, "nas:8971");
});

test("nonsense is null, not an exception", () => {
  for (const value of ["", null, undefined, "nas:99999", "wss://", "a b"]) {
    assert.equal(parseAddress(value), null, String(value));
  }
});

test("settings that cannot work are named", () => {
  assert.equal(addressProblem({ frigateHost: "" }), null);
  assert.equal(addressProblem({ frigateHost: "nas:5000" }), null);
  assert.match(addressProblem({ frigateHost: "nas:99999" }), /not an address/);
  const login = { frigateUser: "viewer", frigatePassword: "x" };
  assert.match(addressProblem({ frigateHost: "nas:5000", ...login }), /not used/);
  assert.equal(addressProblem({ frigateHost: "wss://nas:8971", ...login }), null);
});
