"use strict";

/**
 * Just enough Frigate for the page: the page itself, the layout socket and the
 * stream socket, on a loopback port. A test decides what each stream does by
 * setting `streams[name]`:
 *
 *   "play"         a real picture, in real time (the default for `birdseye`)
 *   "no-frames"    agrees on a codec, then sends nothing
 *   "silent"       opens and never answers
 *   { error }      what go2rtc sends when it cannot serve the stream
 */

const fs = require("fs");
const http = require("http");
const path = require("path");
const { WebSocketServer } = require("ws");

const ROOT = path.join(__dirname, "..");
const PAGE = {
  "/": ["index.html", "text/html"],
  "/app.js": ["app.js", "text/javascript"],
  "/style.css": ["style.css", "text/css"],
};

const CODEC = 'video/mp4; codecs="avc1.640029"';
const FRAME_MS = 100;

// the clip has one fragment per frame: an init segment, then moof+mdat pairs
function readClip() {
  const data = fs.readFileSync(path.join(__dirname, "fixtures", "clip.mp4"));
  const cuts = [];
  for (let at = 0; at < data.length; at += data.readUInt32BE(at)) {
    const type = data.toString("latin1", at + 4, at + 8);
    if (type === "moof" || type === "mfra") cuts.push(at);
  }
  return {
    init: data.subarray(0, cuts[0]),
    frames: cuts.slice(0, -1).map((at, i) => data.subarray(at, cuts[i + 1])),
  };
}

const clip = readClip();

async function startMock() {
  const mock = {
    streams: { birdseye: "play" },
    layout: {
      alpha: { x: 0, y: 0, width: 160, height: 180 },
      beta: { x: 160, y: 0, width: 160, height: 180 },
    },
    // every stream socket: { src, at, closedAt, request }
    connections: [],
    layoutRequests: 0,
    // while false, a socket upgrade is accepted and never answered
    answer: true,
  };

  const layoutSockets = new Set();
  const streamSockets = new Set();
  const wss = new WebSocketServer({ noServer: true });

  const server = http.createServer((req, res) => {
    const page = PAGE[req.url.split("?")[0]];
    if (!page) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": page[1] });
    res.end(fs.readFileSync(path.join(ROOT, page[0])));
  });

  const sendLayout = (ws) =>
    ws.send(
      JSON.stringify({
        topic: "birdseye_layout",
        payload: JSON.stringify(mock.layout),
      }),
    );

  function serveStream(ws, src) {
    const connection = { src, at: Date.now(), closedAt: null, request: null };
    mock.connections.push(connection);
    streamSockets.add(ws);
    let timer = null;

    ws.on("close", () => {
      connection.closedAt = Date.now();
      streamSockets.delete(ws);
      clearInterval(timer);
    });

    ws.on("message", (raw) => {
      connection.request = JSON.parse(raw);
      const mode = mock.streams[src] ?? { error: "mse: stream not found" };
      if (mode === "silent") return;
      if (mode.error) {
        return ws.send(JSON.stringify({ type: "error", value: mode.error }));
      }

      ws.send(JSON.stringify({ type: "mse", value: CODEC }));
      ws.send(clip.init);
      if (mode === "no-frames") return;

      // a second up front, so there is a buffer and therefore a lag
      let next = 0;
      while (next < 10) ws.send(clip.frames[next++]);
      timer = setInterval(() => {
        if (next < clip.frames.length) ws.send(clip.frames[next++]);
      }, FRAME_MS);
    });
  }

  const rawSockets = new Set();
  server.on("connection", (socket) => {
    rawSockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => rawSockets.delete(socket));
  });

  server.on("upgrade", (req, socket, head) => {
    if (!mock.answer) return;
    const url = new URL(req.url, "http://mock");
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (url.pathname === "/live/mse/api/ws") {
        return serveStream(ws, url.searchParams.get("src"));
      }
      layoutSockets.add(ws);
      ws.on("close", () => layoutSockets.delete(ws));
      ws.on("message", () => {
        mock.layoutRequests += 1;
        sendLayout(ws);
      });
    });
  });

  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  mock.url = `http://127.0.0.1:${server.address().port}/`;
  mock.connectionsTo = (src) => mock.connections.filter((c) => c.src === src);
  mock.pushLayout = (layout) => {
    mock.layout = layout;
    layoutSockets.forEach(sendLayout);
  };
  mock.dropStreams = () => streamSockets.forEach((ws) => ws.close());
  mock.stop = () => {
    // an upgraded socket is no longer the http server's to close
    rawSockets.forEach((socket) => socket.destroy());
    return new Promise((done) => server.close(done));
  };
  return mock;
}

module.exports = { startMock };
