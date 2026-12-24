"use strict";

/**
 * Talking to Frigate from the main process: logging in, finding which port it
 * answers on, and deciding whose certificate to accept.
 *
 * No electron in here, so all of it runs under plain node in the tests.
 */

const http = require("http");
const https = require("https");
const { TLS_PORT } = require("./address");

const HTTP_PORT = 5000;

// more than a version string or an error page's first lines are ever needed
const MAX_BODY = 1024;

/** One request, resolving to { status, headers, body } or rejecting. */
function request({ secure, hostname, port, ...options }, body) {
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(
      {
        ...options,
        // node wants an IPv6 address without the brackets a URL needs
        host: hostname.replace(/^\[|\]$/g, ""),
        port,
        // Frigate signs its own certificate, so there is nothing to verify it
        // against. This does mean that something on the network posing as
        // Frigate would be sent the login: see the README
        rejectUnauthorized: false,
      },
      (res) => {
        let text = "";
        const done = () =>
          resolve({ status: res.statusCode, headers: res.headers, body: text });

        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
          if (text.length > MAX_BODY) {
            done();
            req.destroy();
          }
        });
        res.on("end", done);
        res.on("error", reject);
      },
    );

    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * Log in, for the session cookie the wall's sockets need on the TLS port.
 *
 * Frigate's CSRF check passes any request with no Origin header, which is what
 * a request from here is. A page always sends one and never gets the preflight
 * it would need, which is why this cannot be done from the wall itself.
 *
 * @returns {Promise<
 *   | { ok: true, cookie: { name: string, value: string } }
 *   | { ok: false, rejected: boolean, message: string }
 * >} `rejected` means Frigate said no to these credentials, so asking again
 *   will not help. Anything else may pass: Frigate may still be starting.
 */
async function login(address, user, password) {
  const failed = (message, rejected = false) => ({ ok: false, rejected, message });
  const body = JSON.stringify({ user, password });

  let res;
  try {
    res = await request(
      {
        ...address,
        path: `${address.basePath}/api/login`,
        method: "POST",
        timeout: 8000,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      body,
    );
  } catch (err) {
    return failed(`Frigate did not answer the login (${err.message})`);
  }

  if (res.status === 401 || res.status === 403) {
    return failed("Frigate rejected this username and password", true);
  }
  if (res.status !== 200) {
    return failed(`Frigate answered the login with ${res.status}`);
  }

  // the cookie name is configurable in Frigate (auth.cookie_name), so it is
  // read back off the response rather than assumed to be frigate_token
  const [, name, value] =
    /^\s*([^=;\s]+)\s*=\s*([^;]*)/.exec(res.headers["set-cookie"]?.[0] ?? "") ??
    [];
  if (!name) return failed("Frigate accepted the login without a session");

  return { ok: true, cookie: { name, value: value.trim() } };
}

const isVersion = ({ status, body }) =>
  status === 200 && /^"?\d+\.\d+/.test(body.trim());

// The two places a Frigate answers, in the order worth trying. 5000 is the
// unauthenticated http port; 8971 is TLS and, on a stock Frigate, wants a
// login. Both are published by the official compose file.
const CANDIDATES = [
  { secure: false, port: HTTP_PORT, isFrigate: isVersion, scheme: "" },
  {
    secure: true,
    port: TLS_PORT,
    // 401 counts: what is asked is "is it there", not "may I in"
    isFrigate: (res) => res.status === 401 || isVersion(res),
    scheme: "wss://",
  },
];

/**
 * Find which of Frigate's ports answers on a host.
 *
 * @returns {Promise<{ ok: boolean, host?: string, message: string }>}
 */
async function findFrigate(raw, candidates = CANDIDATES) {
  const host = String(raw ?? "").trim();
  if (!host) return { ok: false, message: "Enter an address first" };

  // bare "10.0.0.5" is what someone types; anything more specific is a
  // decision they have already made and is left alone
  if (!/^[a-z0-9.-]+$/i.test(host)) {
    return { ok: false, message: "Enter just the host, without port or scheme" };
  }

  for (const { secure, port, isFrigate, scheme } of candidates) {
    const res = await request({
      secure,
      hostname: host,
      port,
      path: "/api/version",
      method: "GET",
      timeout: 3000,
    }).catch(() => null);

    if (res && isFrigate(res)) {
      const found = `${scheme}${host}:${port}`;
      return {
        ok: true,
        host: found,
        message:
          res.status === 401
            ? `Found Frigate on ${found}. This port needs a login`
            : `Found Frigate on ${found}`,
      };
    }
  }

  const ports = candidates.map((c) => c.port).join(" or ");
  return { ok: false, message: `No Frigate on ${host}, ports ${ports}` };
}

/**
 * Whether to accept a certificate that failed verification.
 *
 * Only for the configured Frigate: a blanket accept would cover every request
 * this app ever makes.
 */
function trustsCertificateOf(requestUrl, address) {
  if (!address?.secure) return false;
  try {
    return new URL(requestUrl).host === address.host;
  } catch {
    return false;
  }
}

module.exports = { CANDIDATES, login, findFrigate, trustsCertificateOf };
