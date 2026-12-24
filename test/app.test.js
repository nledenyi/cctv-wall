"use strict";

/**
 * The real app in the real Electron. This is the only place that shows what
 * Windows does with the windows, so CI runs it there. It needs a display, and
 * is skipped on a machine without one.
 */

const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { _electron } = require("playwright-core");
const { startMock } = require("./mock-frigate");

const skip =
  process.platform === "linux" && !process.env.DISPLAY && "no display";

let app, mock;

afterEach(async () => {
  // kiosk refuses a plain close, as it should
  await app?.evaluate(({ app }) => app.quit()).catch(() => {});
  await app?.close().catch(() => {});
  await mock?.stop();
  app = mock = undefined;
});

async function launch(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cctv-app-"));
  if (config) {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
  }
  app = await _electron.launch({
    executablePath: require("electron"),
    args: [`--user-data-dir=${dir}`, path.join(__dirname, "..")],
  });
}

async function until(check, what, timeout = 20000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    // a page that is reloading cannot be asked, which only means not yet
    last = await check().catch((err) => err.message);
    if (last === true) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for ${what}; last: ${JSON.stringify(last)}`);
}

const pageAt = async (name) => {
  let found;
  await until(async () => {
    found = app.windows().find((w) => w.url().includes(name));
    return Boolean(found);
  }, name);
  return found;
};

/** How the wall's window stands, as the main process sees it. */
const wallWindow = () =>
  app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows().find((w) =>
      w.webContents.getURL().includes("index.html"),
    );
    if (!win) return null;
    return {
      kiosk: win.isKiosk(),
      visible: win.isVisible(),
      bounds: win.getBounds(),
      display: screen.getDisplayMatching(win.getBounds()).bounds,
    };
  });
const inKiosk = async () => {
  const wall = await wallWindow();
  const fills =
    wall?.bounds.width === wall?.display.width &&
    wall?.bounds.height === wall?.display.height;
  return (wall?.kiosk && wall.visible && fills) || wall;
};
const playing = async () =>
  (await pageAt("index.html")).evaluate("wall.state === 'playing'");

test("a kiosk plays the wall, fills the screen and survives a crash", { skip }, async () => {
  mock = await startMock();
  await launch({ windowMode: "kiosk", frigateHost: mock.host });
  await until(inKiosk, "kiosk");
  await until(playing, "the wall to play");
  // a file:// page has no origin Frigate would accept, so the app supplies one
  assert.deepEqual([...new Set(mock.origins)], [`http://${mock.host}`]);

  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer(),
  );
  await until(
    async () => mock.connectionsTo("birdseye").length === 2,
    "the wall to come back",
  );
  await until(inKiosk, "kiosk after the crash");
});

test("a TLS Frigate that starts late is logged in to, its own certificate accepted", { skip }, async () => {
  mock = await startMock({ tls: true });
  // as when the wall PC boots faster than Frigate does
  mock.loginReady = false;
  await launch({
    windowMode: "window",
    frigateHost: `wss://${mock.host}`,
    frigateUser: "viewer",
    frigatePassword: "secret",
  });
  await pageAt("index.html");
  mock.loginReady = true;
  await until(playing, "the wall to play", 40000);
  assert.deepEqual([...new Set(mock.origins)], [`https://${mock.host}`]);
});

test("a first run is set up from the settings window", { skip }, async () => {
  mock = await startMock();
  await launch(null);
  const settings = await pageAt("settings.html");
  await settings.fill("#frigateHost", mock.host);
  await settings.press("#frigateHost", "Tab");
  await until(playing, "the wall to play");

  await settings.selectOption("#windowMode", "kiosk");
  await until(inKiosk, "kiosk");

  // out and back in before Windows has finished leaving full screen
  await settings.evaluate(async () => {
    await window.settings.save({ windowMode: "window" });
    await window.settings.save({ windowMode: "kiosk" });
  });
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(await inKiosk(), true);

  await settings.fill("#reloadHours", "9999");
  await settings.press("#reloadHours", "Tab");
  await until(
    async () => (await settings.inputValue("#reloadHours")) === "168",
    "the limit to be painted back",
  );
  await settings.fill("#escapeHotkey", "Ctrl+Shft+Q");
  await settings.press("#escapeHotkey", "Tab");
  await until(
    async () => /Not a shortcut/.test(await settings.textContent("#hotkeyWarn")),
    "the shortcut warning",
  );
});
