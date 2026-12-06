"use strict";

/*
 * Frigate (upstream #24714, after 0.19) refuses a browser WebSocket whose Origin
 * names a different host than the one the socket was opened against. Its port
 * 5000 grants admin to anyone who reaches it, so without that check any web page
 * a LAN user opened could drive Frigate.
 *
 * The wall is loaded from file://, and a file:// page has no host to match, so
 * every socket it opens (/ws and /live/mse) is refused. The wall is not a
 * foreign page, though: it is this app talking to the one Frigate it is set up
 * for. So for a socket to that host, and only that host, the handshake carries
 * Frigate's own origin. Every other site stays as refused as it was.
 */

// the host part of an authority ("host", "host:port", "[v6]:port"), lower case
const hostOf = (authority) =>
  String(authority ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[([^\]]*)\](:\d+)?$/, "[$1]")
    .replace(/^([^[\]:]+):\d+$/, "$1");

/**
 * The Origin to send with a WebSocket handshake, or null to leave it alone.
 *
 * @param {string} requestUrl the socket URL the renderer is opening
 * @param {string} authority  the configured Frigate host, without scheme or path
 * @returns {string | null}
 */
function frigateOriginFor(requestUrl, authority) {
  const wanted = hostOf(authority);
  if (!wanted) return null;

  let url;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }

  if (url.protocol !== "ws:" && url.protocol !== "wss:") return null;
  if (url.hostname.toLowerCase() !== wanted) return null;

  // Frigate compares host names and ignores ports, but the origin of a page
  // that Frigate itself served would carry its port, so send that
  return `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}`;
}

/**
 * Put `origin` on a header map, replacing an Origin in any letter case.
 *
 * @param {Record<string, string>} headers
 * @param {string} origin
 * @returns {Record<string, string>}
 */
function withOrigin(headers, origin) {
  const next = { ...headers };
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() === "origin") delete next[key];
  }
  next.Origin = origin;
  return next;
}

module.exports = { frigateOriginFor, withOrigin, hostOf };
