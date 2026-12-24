"use strict";

// The page is served next to a proxy that forwards ws and live to Frigate, so
// its own origin and its own directory are the default: on the static host the
// page sits at /<slug>/ and the proxy sits beside it, not at the root.
// ?host=10.0.0.5:5000 talks to a Frigate directly instead.
//
// There is deliberately no fallback address. A file:// load with no ?host= has
// nothing to guess at, and a wrong guess costs more than an empty one: it looks
// like a broken app rather than an unconfigured one. The wiring at the bottom
// says so and connects to nothing.
const DEFAULT_HOST = "";

const HOST_OVERRIDE = new URLSearchParams(location.search).get("host");
const SERVED =
  !HOST_OVERRIDE && /^https?:$/.test(location.protocol) && Boolean(location.host);

const HOST = HOST_OVERRIDE || (SERVED ? location.host : DEFAULT_HOST);
const BASE = SERVED ? location.pathname.replace(/\/[^/]*$/, "") : "";

/**
 * Where the two sockets live, as a scheme and an authority.
 *
 * Frigate's own TLS port (8971) is wss no matter what this page was loaded
 * over, and a page from file:// or from serve.py has no https to inherit, so
 * the scheme has to be sayable on its own: ?host=wss://frigate.example.com:8971
 * reaches Frigate directly, with nothing proxying in between.
 *
 * Without a scheme the page's own protocol decides, which is what a page
 * sitting next to a proxy wants, and is what every existing URL means.
 */
function wsBase(target, base) {
  const scheme = /^(wss?|https?):\/\//i.exec(target);
  if (!scheme) {
    return (location.protocol === "https:" ? "wss://" : "ws://") + target + base;
  }

  // a trailing slash would double up against the /ws and /live/ that get
  // appended, and a path is kept: it is how a Frigate behind a reverse proxy
  // on a subpath is reachable
  const rest = target.slice(scheme[0].length).replace(/\/+$/, "");
  const secure = /^(wss|https)$/i.test(scheme[1]);
  return `${secure ? "wss" : "ws"}://${rest}${base}`;
}

const WS_BASE = wsBase(HOST, BASE);

const BIRDSEYE = "birdseye";

const CAN_PLAY = "MediaSource" in window;

// Codecs offered to go2rtc, narrowed to what this browser can actually play.
// Video only: both elements are muted and nothing unmutes them, so an audio
// track would be sent and buffered for nobody.
const CODECS = !CAN_PLAY
  ? []
  : ["avc1.640029", "avc1.64002A", "avc1.640033", "hvc1.1.6.L153.B0"].filter(
      (c) => MediaSource.isTypeSupported(`video/mp4; codecs="${c}"`),
    );

const video = document.getElementById("video");
const cameraVideo = document.getElementById("camera-video");
const placeholder = document.getElementById("placeholder");
const stage = document.getElementById("stage");
const highlight = document.getElementById("highlight");
const highlightLabel = document.getElementById("highlight-label");
const statusEl = document.getElementById("status");
const statusText = document.getElementById("status-text");
const spinner = document.getElementById("spinner");

const pretty = (name) => name.charAt(0).toUpperCase() + name.slice(1);
const streamLabel = (src) => pretty(src === BIRDSEYE ? "wall" : src);

/* ------------------------------------------------------------------ player */

/**
 * The shortest gap this page will ever leave between one Birdseye socket
 * closing and the next one opening.
 *
 * Frigate hands its Birdseye restream to go2rtc as raw YUV down a FIFO, with
 * no frame markers, and the writer only learns that a reader has gone when a
 * write fails. go2rtc kills that reader as soon as the last consumer leaves
 * and starts a fresh one as soon as a consumer returns, so a page that comes
 * back inside a single Birdseye frame (~100 ms at 10 fps) is never noticed:
 * the new reader inherits a pipe still holding the tail of a half-written
 * frame and decodes every frame after it at the wrong offset. That is a wall
 * of colour-shifted garbage which only a Frigate restart clears. A frame's
 * worth of silence is what lets the next write fail, and a failed write is
 * what makes Frigate throw the pipe away.
 *
 * reconnect() has always waited at least this long and has never caused it.
 * The first connect after a restart, which used to be immediate, has.
 */
const RECONNECT_BASE_MS = 1000;

const RECONNECT_MAX_MS = 10000;

// The layout socket shares these numbers for convenience. Only the stream
// socket needs the floor.
const backoff = (attempt) =>
  Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS);

const STALL_MS = 6000;
// a host that accepts the connection and never answers the upgrade fires no
// event at all, so a socket gets this long to open
const CONNECT_TIMEOUT_MS = 10000;
const CHECK_MS = 2000;
// a healthy state is worth confirming once, not worth keeping on a wall
const OK_STATUS_MS = 2200;

/**
 * Plays a go2rtc stream into a video element over MSE, and keeps it playing:
 * a closed socket reconnects with backoff, and a picture that stops advancing
 * is treated the same way as a closed socket.
 *
 * `state` is one of:
 *   idle     nothing asked for
 *   loading  no picture yet, still trying
 *   playing  has shown a picture since the last (re)connect
 *   failed   gave up, for a reason that `status` gives
 *
 * `status` is what to tell the user, or null. Each player owns its own, and
 * the page shows the one belonging to the current view: sharing one let a
 * reconnect in the background erase the other's error. `onChange` runs after
 * either of them changes.
 */
class MsePlayer {
  constructor(el, onChange) {
    this.video = el;
    this.onChange = onChange;
    this.state = "idle";
    this.status = null;
    this.statusTimer = null;
    this.src = null;
    this.ws = null;
    this.media = null;
    this.buffer = null;
    this.retry = 0;
    this.reason = "";
    this.openedAt = 0;
    this.reconnectTimer = null;
    this.lastProgress = 0;
    this.lastTime = -1;
    setInterval(() => this.checkProgress(), CHECK_MS);
    el.addEventListener("loadeddata", () => this.gotPicture());
  }

  play(src) {
    this.src = src;
    this.retry = 0;
    this.reason = "";
    this.setStatus(null);
    this.open();
  }

  stop() {
    this.src = null;
    this.teardown();
    this.setStatus(null);
    this.setState("idle");
  }

  setState(state) {
    if (state === this.state) return;
    this.state = state;
    this.onChange();
  }

  setStatus(text, kind) {
    clearTimeout(this.statusTimer);
    this.status = text ? { text, kind } : null;
    if (kind === "ok") {
      this.statusTimer = setTimeout(() => this.setStatus(null), OK_STATUS_MS);
    }
    this.onChange();
  }

  open() {
    this.teardown();
    this.setState("loading");

    const src = this.src;
    let ws;

    try {
      ws = new WebSocket(
        `${WS_BASE}/live/mse/api/ws?src=${encodeURIComponent(src)}`,
      );
    } catch (err) {
      // only an address the URL parser rejects throws here, and no amount of
      // retrying makes it parse
      console.warn("could not open stream socket", err.message);
      return this.fail("Check the Frigate address");
    }

    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.openedAt = Date.now();

    const queue = [];

    const drain = () => {
      if (!this.buffer || this.buffer.updating || !queue.length) return;
      try {
        this.buffer.appendBuffer(queue.shift());
      } catch (err) {
        // the rest builds on the chunk that was just lost, and an element that
        // has hit a decode error refuses every one after it: start over
        console.warn("appendBuffer failed", err);
        queue.length = 0;
        this.drop("Playback failed");
      }
    };

    // the media source is only opened once the socket is, so the codecs it
    // asks for cannot be sent before there is something to send them on
    ws.onopen = () => {
      const media = new MediaSource();
      this.media = media;

      media.addEventListener(
        "sourceopen",
        () => {
          URL.revokeObjectURL(this.video.src);
          ws.send(JSON.stringify({ type: "mse", value: CODECS.join() }));
        },
        { once: true },
      );

      this.video.src = URL.createObjectURL(media);
      this.video.play().catch(() => {});
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") {
        queue.push(ev.data);
        drain();
        return;
      }

      const msg = JSON.parse(ev.data);
      if (msg.type === "error") return this.streamError(String(msg.value));
      if (msg.type !== "mse" || this.buffer || !this.media) return;

      const media = this.media;
      let buffer;
      try {
        buffer = media.addSourceBuffer(msg.value);
      } catch (err) {
        console.warn("addSourceBuffer failed", err);
        return this.drop(
          `${streamLabel(src)}: this browser cannot play ${msg.value}`,
        );
      }
      buffer.mode = "segments";
      buffer.addEventListener("updateend", () => {
        // a late event from a stream that has since been torn down
        if (this.buffer !== buffer) return;
        drain();
        this.trim(buffer, media);
      });
      this.buffer = buffer;
    };

    ws.onclose = () => this.reconnect();
    ws.onerror = () => ws.close();
  }

  /**
   * go2rtc sends {"type":"error"}, then nothing, and leaves the socket open.
   *
   * Most of these pass: a camera that is offline, or a source that is slow to
   * start while Frigate restarts. A stream go2rtc has never heard of does not,
   * because Frigate restreams birdseye by itself but never the cameras, so
   * that one says which config entry is missing and stops. The wall keeps
   * trying even then, since nobody is there to press anything once the config
   * is fixed.
   */
  streamError(message) {
    const src = this.src;
    console.warn("stream error", src, message);

    // the whole phrase: a camera's own "404 Not Found" is passed through too
    if (!/stream not found/i.test(message)) {
      return this.drop(`${streamLabel(src)}: ${message}`);
    }
    if (src === BIRDSEYE) {
      return this.drop(
        "The wall is not restreamed. Set birdseye.restream: true in the Frigate config",
      );
    }
    this.fail(
      `${streamLabel(src)} is not restreamed by go2rtc. Add it to go2rtc.streams in the Frigate config`,
    );
  }

  /**
   * The first real picture. Only this counts as connected: go2rtc agrees on a
   * codec before it has a frame, so counting that would report a healthy wall
   * over a black screen and restart the backoff every time.
   */
  gotPicture() {
    if (!this.src) return;
    this.retry = 0;
    this.reason = "";
    this.setStatus(`${streamLabel(this.src)} connected`, "ok");
    this.setState("playing");
  }

  /** Seconds of video received but not shown yet. */
  lag() {
    const ranges = this.buffer?.buffered;
    if (!ranges?.length) return 0;
    return Math.max(0, ranges.end(ranges.length - 1) - this.video.currentTime);
  }

  /** Drop what has been played and stay near the live edge. */
  trim(buffer, media) {
    if (buffer.updating || !buffer.buffered.length) return;

    const start = buffer.buffered.start(0);
    const end = buffer.buffered.end(buffer.buffered.length - 1);

    if (end - start > 15) {
      try {
        buffer.remove(start, end - 15);
        media.setLiveSeekableRange(end - 15, end);
      } catch (err) {
        console.warn("remove failed", err);
      }
    }

    // A tab that was hidden, or a decoder that could not keep up, leaves the
    // picture behind. Skipping to the edge would starve it again straight
    // away, so leave a second of buffer to play out of.
    if (end - this.video.currentTime > 5) {
      this.video.currentTime = end - 1;
      // this jump is ours, so checkProgress must not take it for playback
      this.lastTime = this.video.currentTime;
      if (this.video.paused) this.video.play().catch(() => {});
    }
  }

  checkProgress() {
    if (!this.src || !this.ws) return;
    const now = Date.now();

    if (this.ws.readyState === WebSocket.CONNECTING) {
      const waited = now - this.openedAt;
      if (waited > CONNECT_TIMEOUT_MS) this.drop("No answer from Frigate");
      else if (waited > CHECK_MS) this.setStatus("Connecting", "warn");
      return;
    }
    if (this.ws.readyState !== WebSocket.OPEN) return;

    if (this.video.currentTime !== this.lastTime) {
      this.lastTime = this.video.currentTime;
      this.lastProgress = now;
      return;
    }

    if (this.lastProgress && now - this.lastProgress > STALL_MS) {
      this.drop("Stream stalled");
    }
  }

  /** Close a socket that is no use, and say why while reconnecting. */
  drop(reason) {
    console.warn("dropping stream socket:", reason);
    this.reason = reason;
    this.setStatus(reason, "warn");
    this.ws.onmessage = null;
    // onclose does the reconnecting, so the wait starts once it has closed
    this.ws.close();
  }

  /**
   * Stop for a reason that will not fix itself, and leave the reason on screen.
   */
  fail(message) {
    this.src = null;
    this.teardown();
    this.setStatus(message, "bad");
    this.setState("failed");
  }

  reconnect() {
    if (this.reconnectTimer) return;

    const wait = backoff(this.retry++);
    const countdown = `Reconnecting in ${Math.round(wait / 1000)}s`;
    this.setStatus(
      this.reason ? `${this.reason}. ${countdown}` : countdown,
      "bad",
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, wait);
  }

  teardown() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.lastProgress = 0;
    this.lastTime = -1;
    this.buffer = null;

    if (this.ws) {
      closeQuietly(this.ws);
      this.ws = null;
    }

    // an abandoned media source holds on to its decoder, so switching between
    // streams without closing it out leaves the picture starved of one
    if (this.media) {
      try {
        if (this.media.readyState === "open") this.media.endOfStream();
      } catch (err) {
        console.warn("endOfStream failed", err);
      }
      this.media = null;
      this.video.removeAttribute("src");
      this.video.load();
    }
  }
}

/** Close a socket without hearing from it again. */
function closeQuietly(ws) {
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = null;
  ws.onclose = null;
  ws.close();
}

/* ------------------------------------------------------------------ layout */

/**
 * Keeps the birdseye layout Frigate publishes: which camera is drawn into
 * which rectangle of the composed canvas.
 *
 * The layout arrives ahead of the picture it describes, which still has to
 * play out of the buffer. `lag` says how far behind the picture is, in
 * seconds, and a layout waits that long before it counts: otherwise a click
 * just after a change opens a camera other than the one on screen.
 */
class LayoutFeed {
  constructor(lag, onChange) {
    this.lag = lag;
    this.onChange = onChange;
    this.cells = {};
    this.retry = 0;
    this.ws = null;
    this.retryTimer = null;
    this.connectTimer = null;
    this.nextApply = 0;
  }

  retryLater() {
    clearTimeout(this.connectTimer);
    this.retryTimer = setTimeout(() => this.open(), backoff(this.retry++));
  }

  /** Connect, replacing any connection there already is. */
  open() {
    clearTimeout(this.retryTimer);
    clearTimeout(this.connectTimer);
    if (this.ws) closeQuietly(this.ws);

    let ws;

    try {
      ws = new WebSocket(`${WS_BASE}/ws`);
    } catch (err) {
      // an address that does not parse: the wall's own player says so
      console.warn("could not open layout socket", err.message);
      return;
    }

    this.ws = ws;
    this.connectTimer = setTimeout(() => ws.close(), CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      clearTimeout(this.connectTimer);
      // the layout is only pushed when it changes, so ask for the current one
      ws.send(JSON.stringify({ topic: "birdseyeLayout" }));
    };

    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.topic !== "birdseye_layout") return;

      const payload =
        typeof msg.payload === "string" ? JSON.parse(msg.payload) : msg.payload;
      if (!payload) return;

      // reset on real data, not on the handshake: Frigate accepts and then
      // drops connections while it restarts, which would peg the backoff at
      // its first step and open one socket a second for the whole outage
      this.retry = 0;
      this.schedule(payload);
    };

    ws.onerror = () => ws.close();
    ws.onclose = () => this.retryLater();
  }

  schedule(cells) {
    const now = Date.now();
    // never ahead of a layout that is already waiting, or a shrinking lag
    // would put the older one on last
    this.nextApply = Math.max(this.nextApply, now + this.lag() * 1000);
    setTimeout(() => {
      this.cells = cells;
      this.onChange();
    }, this.nextApply - now);
  }

  /** The camera drawn at a point in canvas pixels, if any. */
  at(x, y) {
    for (const [camera, cell] of Object.entries(this.cells)) {
      if (
        x >= cell.x &&
        x < cell.x + cell.width &&
        y >= cell.y &&
        y < cell.y + cell.height
      ) {
        return camera;
      }
    }
    return null;
  }
}

/* -------------------------------------------------------------- projection */

/**
 * The video is letterboxed by object-fit: contain, so the picture is not the
 * element. Everything below converts between the two.
 */
function projection() {
  const rect = video.getBoundingClientRect();
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;

  const scale = Math.min(rect.width / vw, rect.height / vh);
  return {
    scale,
    left: rect.left + (rect.width - vw * scale) / 2,
    top: rect.top + (rect.height - vh * scale) / 2,
    width: vw,
    height: vh,
  };
}

function toCanvas(clientX, clientY) {
  const p = projection();
  if (!p) return null;

  const x = (clientX - p.left) / p.scale;
  const y = (clientY - p.top) / p.scale;
  if (x < 0 || y < 0 || x >= p.width || y >= p.height) return null;

  return { x, y };
}

function placeHighlight(cell) {
  const p = projection();
  if (!p) return;

  highlight.style.left = `${p.left + cell.x * p.scale}px`;
  highlight.style.top = `${p.top + cell.y * p.scale}px`;
  highlight.style.width = `${cell.width * p.scale}px`;
  highlight.style.height = `${cell.height * p.scale}px`;
}

/* ------------------------------------------------------------------ wiring */

let current = BIRDSEYE;
let hovered = null;
let held = false;
let wallHasPlayed = false;

// The wall runs for as long as the page does, so going back to it is a
// visibility change rather than a reconnect. A camera gets its own player.
const wall = new MsePlayer(video, () => {
  if (wall.state === "loading") hideHighlight();
  render();
});
const camera = new MsePlayer(cameraVideo, () => {
  if (camera.state === "playing") held = false;
  render();
});
const layout = new LayoutFeed(() => wall.lag(), hideHighlight);

// A Frigate that vanished without closing its sockets leaves the layout one
// looking open for good, and it carries nothing between layout changes that
// would give it away. The wall notices such an outage, so its next picture is
// the moment to ask again.
video.addEventListener("loadeddata", () => {
  if (wallHasPlayed) layout.open();
  wallHasPlayed = true;
});

/** Everything on screen that depends on which view it is and how it is doing. */
function render() {
  const viewing = current !== BIRDSEYE;

  // The camera's element is opaque, so without a picture it would be a black
  // rectangle over the wall. Leaving it off shows the held tile on a first
  // load, and on a reconnect the wall, which has the same camera live.
  cameraVideo.classList.toggle("on", viewing && camera.state === "playing");
  placeholder.classList.toggle("on", viewing && held);
  spinner.classList.toggle("on", viewing && camera.state === "loading");

  const { status } = viewing ? camera : wall;
  // the text stays when there is nothing to say, so it can fade out
  if (status) {
    statusText.textContent = status.text;
    statusEl.className = `status show ${status.kind}`;
  } else {
    statusEl.classList.remove("show");
  }
}

function hideHighlight() {
  hovered = null;
  highlight.classList.remove("on");
}

/**
 * Hold up the tile that was clicked, taken straight out of the frame already
 * on screen, so the wait for the camera is not spent looking at black.
 */
function holdTile({ x, y, width, height }) {
  if (!video.videoWidth) return;

  placeholder.width = width;
  placeholder.height = height;
  placeholder
    .getContext("2d")
    .drawImage(video, x, y, width, height, 0, 0, width, height);
  held = true;
}

function show(name) {
  if (name === current) return;
  current = name;
  held = false;
  hideHighlight();

  if (name === BIRDSEYE) {
    camera.stop();
  } else {
    if (layout.cells[name]) holdTile(layout.cells[name]);
    camera.play(name);
  }
  bumpIdleReturn();
}

/** The camera under the pointer, if any. */
function cameraAt(event) {
  const point = toCanvas(event.clientX, event.clientY);
  return point && layout.at(point.x, point.y);
}

stage.addEventListener("mousemove", (e) => {
  activity();
  if (current !== BIRDSEYE) return;

  const under = cameraAt(e);
  if (!under) return hideHighlight();

  if (under !== hovered) {
    hovered = under;
    highlightLabel.textContent = pretty(under);
    highlight.classList.add("on");
  }
  placeHighlight(layout.cells[under]);
});

stage.addEventListener("mouseleave", hideHighlight);

stage.addEventListener("click", (e) => {
  // the second half of a double click would undo what the first half did
  if (e.detail > 1) return;
  if (current !== BIRDSEYE) return show(BIRDSEYE);

  const under = cameraAt(e);
  if (under) show(under);
});

document.addEventListener("keydown", (e) => {
  activity();
  if (e.key === "Escape") show(BIRDSEYE);
  if (e.key === "f") document.documentElement.requestFullscreen?.();
});

// the highlight is placed in screen pixels, so it has to follow the video
window.addEventListener("resize", () => {
  if (hovered && layout.cells[hovered]) placeHighlight(layout.cells[hovered]);
});

// a wall display should not show a cursor sitting in the middle of it, or the
// highlight that cursor left behind
let idleTimer = null;

function goIdle() {
  stage.classList.add("idle");
  hideHighlight();
}

// Someone opens a camera, gets distracted, and the wall shows one corner of
// the property until a human touches the mouse again. Go back on our own.
const IDLE_RETURN =
  Number(new URLSearchParams(location.search).get("idle")) || 0;

let returnTimer = null;

function bumpIdleReturn() {
  clearTimeout(returnTimer);
  if (!IDLE_RETURN || current === BIRDSEYE) return;
  returnTimer = setTimeout(() => show(BIRDSEYE), IDLE_RETURN * 1000);
}

function activity() {
  stage.classList.remove("idle");
  clearTimeout(idleTimer);
  idleTimer = setTimeout(goIdle, 3000);
  bumpIdleReturn();
}
activity();

if (!CAN_PLAY) {
  wall.fail("This browser cannot play the stream");
} else if (!HOST) {
  // Nothing is configured, which is not a failure to retry. Electron opens its
  // settings window for this case; a plain page can only say what it needs.
  wall.fail("No Frigate address. Add ?host=<host:port> to the URL");
} else {
  layout.open();
  // Deliberately not immediate: see RECONNECT_BASE_MS. Restarting this app
  // closes the old socket, and connecting straight away reopens it about
  // 25 ms later, which is the one path that corrupts the Birdseye stream.
  setTimeout(() => wall.play(BIRDSEYE), RECONNECT_BASE_MS);
}
