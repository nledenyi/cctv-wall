"use strict";

const { test, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { startMain, settle, display } = require("./fake-electron");

const KIOSK = {
  windowMode: "kiosk",
  frigateHost: "10.0.0.5:5000",
  escapeHotkey: "Control+Shift+Q",
};
const TLS = {
  ...KIOSK,
  frigateHost: "wss://nas:8971",
  frigateUser: "viewer",
  frigatePassword: "secret",
};

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  mock.method(console, "warn", () => {});
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

async function pass(ms) {
  mock.timers.tick(ms);
  await settle();
}

const pressHotkey = (main) => [...main.hotkeys.values()][0]();

test("a first run opens the settings, a configured one does not", async () => {
  assert.ok((await startMain(null)).settings());
  assert.equal((await startMain(KIOSK)).settings(), undefined);
});

test("the shortcut leaves kiosk and comes back", async () => {
  const main = await startMain(KIOSK);
  await pass(200);
  assert.equal(main.wall().kiosk, true);
  pressHotkey(main);
  await pass(200);
  assert.equal(main.wall().kiosk, false);
  pressHotkey(main);
  await pass(200);
  assert.equal(main.wall().kiosk, true);
});

test("pressing it twice quickly does not strand the wall outside kiosk", async () => {
  const main = await startMain(KIOSK);
  await pass(200);
  pressHotkey(main);
  await pass(50);
  pressHotkey(main);
  await pass(200);
  assert.equal(main.wall().kiosk, true);
});

test("a monitor that blinks does not strand the wall outside kiosk", async () => {
  const [builtIn, dell] = [display(1, "Built-in", 0), display(2, "DELL", 1920)];
  const main = await startMain({
    ...KIOSK,
    display: { label: "DELL", index: 1, originX: 1920, originY: 0 },
  });
  await pass(200);
  main.displays = [builtIn];
  main.screen.emit("display-removed");
  await pass(50);
  main.displays = [builtIn, dell];
  main.screen.emit("display-added");
  await pass(200);
  assert.equal(main.wall().kiosk, true);
  assert.equal(main.wall().bounds.x, 1920);
});

test("the wall follows its monitor to a new resolution", async () => {
  const main = await startMain(KIOSK);
  await pass(200);
  main.displays = [display(1, "Built-in", 0, 3840, 2160)];
  main.screen.emit("display-metrics-changed");
  await pass(200);
  assert.equal(main.wall().bounds.width, 3840);
  assert.equal(main.wall().kiosk, true);
});

test("a mode picked in the settings shows, whatever the shortcut did", async () => {
  const main = await startMain({ ...KIOSK, windowMode: "window" });
  pressHotkey(main);
  await main.invoke("config:save", { windowMode: "kiosk" });
  await pass(200);
  assert.equal(main.wall().kiosk, true);

  pressHotkey(main);
  await main.invoke("config:save", { windowMode: "fullscreen" });
  await pass(200);
  assert.equal(main.wall().full, true);
});

test("a wall that boots before Frigate logs in once Frigate is up", async () => {
  let up = false;
  const main = await startMain(TLS, {
    login: async () =>
      up
        ? { ok: true, cookie: { name: "t", value: "1" } }
        : { ok: false, rejected: false, message: "no answer" },
  });
  assert.equal(main.wall().loads.length, 1);
  assert.equal(main.cookies.length, 0);

  await pass(5000);
  up = true;
  await pass(10000);
  assert.equal(main.cookies.length, 1);
  // the page reconnects with the cookie by itself
  assert.equal(main.wall().loads.length, 1);
  assert.equal(main.cookies[0].sameSite, "no_restriction");
  assert.equal(main.cookies[0].url, "https://nas:8971");
});

test("a session is renewed before it runs out, without a reload", async () => {
  const main = await startMain(
    { ...TLS, reloadHours: 0 },
    { login: async () => ({ ok: true, cookie: { name: "t", value: "1" } }) },
  );
  for (let hour = 0; hour < 24; hour++) await pass(3600000);
  assert.ok(main.cookies.length >= 4, `${main.cookies.length} logins in a day`);
  assert.equal(main.wall().loads.length, 1);
});

test("wrong credentials are reported and not tried again", async () => {
  let tries = 0;
  const main = await startMain(TLS, {
    login: async () => {
      tries += 1;
      return { ok: false, rejected: true, message: "rejected" };
    },
  });
  await pass(600000);
  assert.equal(tries, 1);
  assert.equal(main.invoke("config:get").sourceProblem, "rejected");
});

test("a save overtakes a login that is still waiting", async () => {
  const waiting = [];
  const main = await startMain(TLS, {
    login: (_address, user) =>
      new Promise((done) =>
        waiting.push(() => done({ ok: true, cookie: { name: "t", value: user } })),
      ),
  });
  main.invoke("config:save", { frigateUser: "second" });
  waiting[1]();
  await settle();
  waiting[0]();
  await settle();
  assert.deepEqual(main.cookies.map((c) => c.value), ["second"]);
  assert.equal(main.wall().loads.length, 1);
});

test("tray Reload and a crashed renderer log in again", async () => {
  let logins = 0;
  const main = await startMain(TLS, {
    login: async () => {
      logins += 1;
      return { ok: true, cookie: { name: "t", value: "1" } };
    },
  });
  main.trayMenu.find((item) => item.label === "Reload").click();
  await settle();
  assert.equal(logins, 2);
  main.wall().webContents.emit("render-process-gone");
  await pass(3000);
  assert.equal(logins, 3);
  assert.equal(main.wall().loads.length, 3);
});

test("an address that cannot parse still gets a window, and is named", async () => {
  const main = await startMain({ ...TLS, frigateHost: "wss://nas:89711" });
  assert.equal(main.wall().loads.length, 1);
  assert.match(main.invoke("config:get").sourceProblem, /not an address/);
});

test("a wall closed during setup comes back with the next save", async () => {
  const main = await startMain(null);
  main.wall().destroy();
  assert.equal(main.wall(), undefined);
  await main.invoke("config:save", { frigateHost: "10.0.0.5:5000" });
  await settle();
  assert.equal(main.wall().loads.length, 1);
});

test("a monitor is picked by identity, and one that is gone changes nothing", async () => {
  const main = await startMain(KIOSK);
  await main.invoke("config:pickDisplay", 2);
  assert.equal(main.readConfig().display.label, "DELL");
  await main.invoke("config:pickDisplay", 99);
  assert.equal(main.readConfig().display.label, "DELL");
});

test("a mistyped shortcut is not registered as something else", async () => {
  const main = await startMain(KIOSK);
  const view = await main.invoke("config:save", { escapeHotkey: "Ctrl+Shft+Q" });
  assert.equal(view.hotkeyProblem, "invalid");
  assert.equal(main.hotkeys.size, 0);
});
