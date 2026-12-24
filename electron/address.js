"use strict";

/**
 * The Frigate address, read in one place.
 *
 * The setting is what someone typed: "host", "host:port", or either with a
 * scheme and a path (wss://host:8971/frigate). Everything that needs a part of
 * it, the login, the certificate exception and the Origin header, takes it
 * from here, so they cannot disagree about upper case, IPv6 or a default port.
 */

const TLS_PORT = 8971;

/**
 * @returns {{
 *   secure: boolean,    // TLS, so wss and https
 *   hostname: string,   // lower case, IPv6 in brackets
 *   port: number,
 *   host: string,       // hostname, and the port unless it is the default
 *   basePath: string,   // "" or "/frigate"
 * } | null} null for an address that is empty or does not parse
 */
function parseAddress(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;

  const scheme = /^(wss?|https?):\/\//i.exec(text);
  const secure = Boolean(scheme && /^(wss|https)$/i.test(scheme[1]));
  const rest = scheme ? text.slice(scheme[0].length) : text;

  let url;
  try {
    url = new URL(`${secure ? "https" : "http"}://${rest}`);
  } catch {
    return null;
  }

  return {
    secure,
    hostname: url.hostname,
    port: Number(url.port) || (secure ? 443 : 80),
    host: url.host,
    basePath: url.pathname.replace(/\/+$/, ""),
  };
}

/**
 * Frigate's TLS port typed without a scheme means wss: a plain socket to it
 * never works, and the settings page invites typing exactly that.
 */
function normalizeAddress(value) {
  const text = String(value ?? "").trim();
  const bare = text && !text.includes("://");
  return bare && parseAddress(text)?.port === TLS_PORT ? `wss://${text}` : text;
}

/** What is wrong with the address as configured, for the settings page. */
function addressProblem({ frigateHost, frigateUser, frigatePassword }) {
  if (!frigateHost) return null;

  const address = parseAddress(frigateHost);
  if (!address) return "This is not an address the wall can open";
  if (!address.secure && (frigateUser || frigatePassword)) {
    return "The login is not used: it is only sent to a wss:// address";
  }
  return null;
}

module.exports = { TLS_PORT, parseAddress, normalizeAddress, addressProblem };
