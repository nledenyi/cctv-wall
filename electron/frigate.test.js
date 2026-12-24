"use strict";

const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const { parseAddress } = require("./address");
const { login, findFrigate, trustsCertificateOf } = require("./frigate");

let server, requests, reply;

beforeEach(async () => {
  requests = [];
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ url: req.url, headers: req.headers, body });
      reply(res);
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
});
afterEach(() => new Promise((done) => server.close(done)));

const answer = (status, body = "", headers = {}) =>
  (reply = (res) => res.writeHead(status, headers).end(body));
const port = () => server.address().port;
const signIn = (path = "") =>
  login(parseAddress(`127.0.0.1:${port()}${path}`), "viewer", "secret");

test("a login returns the cookie under whatever name Frigate uses", async () => {
  answer(200, "", { "Set-Cookie": "my_token=a.b=c; HttpOnly; SameSite=lax" });
  assert.deepEqual(await signIn(), {
    ok: true,
    cookie: { name: "my_token", value: "a.b=c" },
  });
  assert.equal(requests[0].url, "/api/login");
  assert.deepEqual(JSON.parse(requests[0].body), { user: "viewer", password: "secret" });
  // an Origin header would fail Frigate's CSRF check
  assert.equal(requests[0].headers.origin, undefined);
});

test("a Frigate on a subpath is logged in to on that subpath", async () => {
  answer(200, "", { "Set-Cookie": "t=1" });
  await signIn("/frigate/");
  assert.equal(requests[0].url, "/frigate/api/login");
});

test("wrong credentials are final, a Frigate still starting is not", async () => {
  answer(401);
  assert.equal((await signIn()).rejected, true);
  answer(502);
  assert.equal((await signIn()).rejected, false);
  const nobody = await login(parseAddress("127.0.0.1:1"), "viewer", "secret");
  assert.equal(nobody.ok, false);
  assert.equal(nobody.rejected, false);
});

test("a 200 without a session is not a login", async () => {
  answer(200);
  assert.equal((await signIn()).ok, false);
});

const { CANDIDATES } = require("./frigate");
// the real rules, on the one port a test may use
const find = (which, host = "127.0.0.1") =>
  findFrigate(host, [{ ...CANDIDATES[which], secure: false, port: port() }]);

test("only something that answers like Frigate is Frigate", async () => {
  answer(200, "0.19.0-de79f4b8f");
  assert.equal((await find(0)).host, `127.0.0.1:${port()}`);
  answer(404, "not found");
  assert.equal((await find(0)).ok, false);
  answer(200, "<!doctype html>".repeat(1000));
  assert.equal((await find(0)).ok, false);
});

test("the TLS port may ask for a login, port 5000 may not", async () => {
  answer(401);
  assert.equal((await find(0)).ok, false);
  const secure = await find(1);
  assert.equal(secure.host, `wss://127.0.0.1:${port()}`);
  assert.match(secure.message, /needs a login/);
});

test("an address that is already specific is not probed", async () => {
  assert.equal((await find(0, "nas:5000")).ok, false);
  assert.equal((await find(0, " ")).ok, false);
  assert.equal(requests.length, 0);
});

test("the certificate exception covers the configured Frigate and nothing else", () => {
  const trusts = (url, setting) => trustsCertificateOf(url, parseAddress(setting));
  assert.equal(trusts("wss://nas:8971/ws", "wss://NAS:8971"), true);
  assert.equal(trusts("wss://nas/ws", "wss://nas:443"), true);
  assert.equal(trusts("https://nas:9000/", "wss://nas:8971"), false);
  assert.equal(trusts("https://github.com/", "wss://nas:8971"), false);
  assert.equal(trusts("https://nas:5000/", "nas:5000"), false);
  assert.equal(trusts("https://nas/", ""), false);
  assert.equal(trusts("nonsense", "wss://nas"), false);
});
