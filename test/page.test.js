"use strict";

/**
 * The page in a real browser, against a mock Frigate. Needs Google Chrome
 * installed: Chromium builds without H.264 cannot play the stream.
 */

const { test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const { startMock } = require("./mock-frigate");

let browser, mock, page, errors;

before(async () => {
  browser = await chromium.launch({ channel: "chrome" });
});
after(() => browser.close());

beforeEach(async () => {
  mock = await startMock();
  page = await browser.newPage({ viewport: { width: 640, height: 360 } });
  errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
});

afterEach(async () => {
  await page.close();
  await mock.stop();
  assert.deepEqual(errors, [], "the page threw");
});

const ALPHA = [160, 180];
const BETA = [480, 180];

const open = (query = "") => page.goto(mock.url + query);
const chip = () =>
  page.$eval("#status", (el) =>
    el.classList.contains("show") ? el.textContent.trim() : "",
  );
const isOn = (id) => page.$eval(id, (el) => el.classList.contains("on"));
const evaluate = (expression) => page.evaluate(expression);

async function until(check, what, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) {
      assert.fail(`timed out waiting for ${what}; chip: "${await chip()}"`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

const wallPlaying = (timeout) =>
  until(() => evaluate("wall.state === 'playing'"), "the wall to play", timeout);
const layoutKnown = () =>
  until(() => evaluate("'alpha' in layout.cells"), "the layout");

async function openPlaying(query) {
  await open(query);
  await wallPlaying();
  await layoutKnown();
}

test("a reload leaves the Birdseye stream alone for a second", async () => {
  await openPlaying();
  await page.reload();
  await wallPlaying();
  const [first, second] = mock.connectionsTo("birdseye");
  const gap = second.at - first.closedAt;
  // less than this corrupts the stream for every viewer: RECONNECT_BASE_MS
  assert.ok(gap >= 900, `reconnected after ${gap} ms`);
});

test("only video codecs are asked for", async () => {
  await openPlaying();
  assert.match(mock.connections[0].request.value, /^avc1[^a-z]+(,(avc1|hvc1)[^,]+)*$/);
});

test("a passing go2rtc error does not take the wall down for good", async () => {
  mock.streams.birdseye = { error: "mse: streams: exec: timeout" };
  await open();
  await until(async () => /exec: timeout.*Reconnecting/.test(await chip()), "the reason");
  mock.streams.birdseye = "play";
  await wallPlaying();
  assert.match(await chip(), /Wall connected/);
});

test("the wall keeps trying even when go2rtc does not know it", async () => {
  delete mock.streams.birdseye;
  await open();
  await until(async () => /birdseye\.restream/.test(await chip()), "the advice");
  mock.streams.birdseye = "play";
  await wallPlaying();
});

test("a camera missing from go2rtc says so and stops, without a spinner", async () => {
  await openPlaying();
  await page.mouse.click(...ALPHA);
  await until(async () => /Alpha is not restreamed/.test(await chip()), "the message");
  await page.waitForTimeout(1500);
  assert.equal(await isOn("#spinner"), false);
  assert.equal(mock.connectionsTo("alpha").length, 1);
});

test("a camera's own 'not found' is not blamed on the go2rtc config", async () => {
  mock.streams.alpha = { error: "mse: rtsp: 404 Not Found" };
  await openPlaying();
  await page.mouse.click(...ALPHA);
  await until(async () => /404 Not Found/.test(await chip()), "the message");
  assert.doesNotMatch(await chip(), /go2rtc/);
  mock.streams.alpha = "play";
  await until(() => isOn("#camera-video"), "the camera to recover");
  assert.equal(await isOn("#spinner"), false);
  assert.equal(await isOn("#placeholder"), false);
});

test("clicking a tile opens that camera, and Escape goes back", async () => {
  mock.streams.beta = "play";
  await openPlaying();
  await page.mouse.click(...BETA);
  await until(() => isOn("#camera-video"), "the camera");
  await page.keyboard.press("Escape");
  assert.equal(await isOn("#camera-video"), false);
  assert.equal(await evaluate("wall.state"), "playing");
  assert.equal(mock.connectionsTo("birdseye").length, 1);
});

test("the clicked tile is held up while the camera loads", async () => {
  mock.streams.alpha = "silent";
  await openPlaying();
  await page.mouse.click(...ALPHA);
  assert.equal(await isOn("#placeholder"), true);
  assert.equal(await isOn("#spinner"), true);
});

test("a double click opens the camera rather than nothing", async () => {
  mock.streams.alpha = "play";
  await openPlaying();
  await page.mouse.dblclick(...ALPHA);
  assert.equal(await evaluate("current"), "alpha");
});

test("each view keeps its own status", async () => {
  await openPlaying();
  await page.mouse.click(...ALPHA);
  await until(async () => /Alpha is not/.test(await chip()), "the camera error");
  mock.streams.birdseye = { error: "mse: exec: timeout" };
  mock.dropStreams();
  await until(() => evaluate("wall.status?.kind === 'bad'"), "the wall to fail");
  assert.match(await chip(), /Alpha is not/);
  await page.keyboard.press("Escape");
  await until(async () => /Reconnecting/.test(await chip()), "the wall's status");
});

test("a new layout waits for the picture it describes", async () => {
  await openPlaying();
  const { alpha, beta } = mock.layout;
  mock.pushLayout({ alpha: beta, beta: alpha });
  await page.waitForTimeout(150);
  assert.equal(await evaluate("layout.at(10, 10)"), "alpha");
  await until(() => evaluate("layout.at(10, 10) === 'beta'"), "the new layout", 3000);
});

test("a picture that never comes is not reported as connected", async () => {
  mock.streams.birdseye = "no-frames";
  await open();
  await until(() => evaluate("wall.buffer !== null"), "the negotiation");
  await until(async () => /Stream stalled/.test(await chip()), "the stall", 15000);
  assert.equal(await evaluate("wall.retry"), 1);
  await until(() => mock.connectionsTo("birdseye").length === 2, "a retry");
  await until(async () => (await evaluate("wall.retry")) === 2, "backoff", 15000);
});

test("a format the browser cannot play is named", async () => {
  mock.streams.birdseye = { codec: 'video/mp4; codecs="nope"' };
  await open();
  await until(async () => /cannot play.*nope/.test(await chip()), "the reason");
  mock.streams.birdseye = "play";
  await wallPlaying();
});

test("a picture that breaks is replaced at once, not after a stall", async () => {
  await openPlaying();
  await evaluate(
    "wall.buffer.appendBuffer = () => { throw new Error('decode error') }",
  );
  await until(async () => /Playback failed/.test(await chip()), "the reason", 3000);
  await wallPlaying();
});

test("a host that never answers is reported and retried", async () => {
  await page.clock.install();
  await open();
  mock.answer = false;
  await page.clock.runFor(4500);
  assert.equal(await chip(), "Connecting");
  await page.clock.runFor(9000);
  await until(async () => /No answer from Frigate/.test(await chip()), "the reason");
  mock.answer = true;
  await page.clock.resume();
  // the retry may have started before the host came back, and has to time out
  await wallPlaying(20000);
  await layoutKnown();
});

test("an address that cannot parse says so, once", async () => {
  await open("?host=10.0.0.5:99999");
  await until(async () => (await chip()) === "Check the Frigate address", "the message");
  await page.waitForTimeout(1500);
  assert.equal(await chip(), "Check the Frigate address");
});

test("the scheme in ?host= decides, in any letter case", async () => {
  await open();
  const base = (host) => evaluate(`wsBase(${JSON.stringify(host)}, "")`);
  assert.equal(await base("a:5000"), "ws://a:5000");
  assert.equal(await base("wss://a:8971/"), "wss://a:8971");
  assert.equal(await base("HTTPS://a/frigate/"), "wss://a/frigate");
});

test("a browser without MediaSource gets a message, not a blank page", async () => {
  await page.addInitScript(() => delete window.MediaSource);
  await open();
  assert.match(await chip(), /cannot play/);
});

test("the highlight leaves with the cursor", async () => {
  await openPlaying();
  await page.mouse.move(...ALPHA);
  assert.equal(await isOn("#highlight"), true);
  await until(async () => !(await isOn("#highlight")), "the highlight to go", 5000);
});

test("an outage makes the page ask for the layout again", async () => {
  await openPlaying();
  const before = mock.layoutRequests;
  mock.dropStreams();
  await until(() => mock.layoutRequests > before, "a new layout request");
});

test("a camera left open goes back to the wall by itself", async () => {
  mock.streams.alpha = "play";
  await openPlaying("?idle=1");
  await page.mouse.click(...ALPHA);
  await until(() => evaluate("current === BIRDSEYE"), "the wall", 3000);
});
