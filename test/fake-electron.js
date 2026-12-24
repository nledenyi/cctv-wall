"use strict";

/**
 * A stand-in for electron, so main.js can be started under plain node and its
 * decisions checked. It records what main asked for; it says nothing about
 * what Windows does with it. test/app.test.js is for that.
 */

const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const MAIN_DIR = path.join(__dirname, "..", "electron");

const display = (id, label, x, width = 1920, height = 1080) => ({
  id,
  label,
  bounds: { x, y: 0, width, height },
  workArea: { x, y: 0, width, height: height - 40 },
  workAreaSize: { width, height: height - 40 },
});

/** Start main.js fresh with this saved config. */
async function startMain(saved, { login } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "cctv-main-"));
  if (saved) {
    fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify(saved));
  }

  const handlers = {};
  const fake = {
    windows: [],
    displays: [display(1, "Built-in", 0), display(2, "DELL", 1920)],
    cookies: [],
    hotkeys: new Map(),
    trayMenu: [],
    invoke: (channel, ...args) => handlers[channel](null, ...args),
    readConfig: () =>
      JSON.parse(fs.readFileSync(path.join(userData, "config.json"), "utf8")),
  };

  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      Object.assign(this, { options, kiosk: false, full: false, loads: [] });
      this.bounds = {
        x: options.x,
        y: options.y,
        width: options.width,
        height: options.height,
      };
      this.webContents = Object.assign(new EventEmitter(), {
        sent: [],
        send: (...message) => this.webContents.sent.push(message),
        setWindowOpenHandler() {},
      });
      fake.windows.push(this);
    }
    isDestroyed = () => this.destroyed === true;
    destroy() {
      this.destroyed = true;
      fake.windows.splice(fake.windows.indexOf(this), 1);
      this.emit("closed");
    }
    isKiosk = () => this.kiosk;
    setKiosk = (on) => (this.kiosk = on);
    isFullScreen = () => this.full;
    setFullScreen = (on) => (this.full = on);
    getBounds = () => this.bounds;
    setBounds = (bounds) => (this.bounds = { ...bounds });
    loadURL = (url) => this.loads.push(url);
    loadFile = (file) => this.loads.push(file);
    setAlwaysOnTop() {}
    setSkipTaskbar() {}
    show() {}
    focus() {}
    moveTop() {}
  }

  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => userData,
    getVersion: () => "0.0.0",
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    quit() {},
  });
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => fake.displays,
    getPrimaryDisplay: () => fake.displays[0],
    getDisplayMatching: ({ x }) =>
      fake.displays.find((d) => x >= d.bounds.x && x < d.bounds.x + d.bounds.width) ??
      fake.displays[0],
  });

  const electron = {
    app,
    BrowserWindow,
    screen,
    Menu: {
      buildFromTemplate: (template) => template,
      setApplicationMenu() {},
    },
    Tray: class extends EventEmitter {
      setToolTip() {}
      setContextMenu = (template) => (fake.trayMenu = template);
    },
    globalShortcut: {
      unregisterAll: () => fake.hotkeys.clear(),
      register: (key, run) => Boolean(fake.hotkeys.set(key, run)),
    },
    ipcMain: { handle: (channel, run) => (handlers[channel] = run) },
    powerSaveBlocker: { start: () => 1, stop() {} },
    session: {
      defaultSession: {
        webRequest: { onBeforeSendHeaders() {} },
        cookies: { set: async (cookie) => fake.cookies.push(cookie) },
      },
    },
  };

  for (const file of Object.keys(require.cache)) {
    if (file.startsWith(MAIN_DIR)) delete require.cache[file];
  }
  require.cache[require.resolve("electron")] = { exports: electron };
  if (login) require("../electron/frigate").login = login;
  require("../electron/main");
  await settle();

  fake.app = app;
  fake.screen = screen;
  fake.wall = () => fake.windows.find((w) => !w.options.webPreferences.preload);
  fake.settings = () => fake.windows.find((w) => w.options.webPreferences.preload);
  fake.wall()?.emit("ready-to-show");
  return fake;
}

/** Let promises that are already resolved run their course. */
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

module.exports = { startMain, settle, display };
