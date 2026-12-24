"use strict";

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  globalShortcut,
  ipcMain,
  powerSaveBlocker,
  screen,
  session,
} = require("electron");
const path = require("path");
const { pathToFileURL } = require("url");

const { parseAddress, addressProblem } = require("./address");
const configStore = require("./config");
const displayRules = require("./displays");
const frigate = require("./frigate");
const { isUsableHotkey } = require("./hotkey");
const { frigateOriginFor, withOrigin } = require("./origin");
const { describe: describeUpdate } = require("./updates");

let config = null;
let win = null;
let settingsWin = null;
let tray = null;
let blockerId = null;
let reloadTimer = null;
let placeTimer = null;
let placed = null;
let quitting = false;
let escaped = false;
// null, or why the escape shortcut does nothing: "invalid" or "taken"
let hotkeyProblem = null;
let loadGeneration = 0;
let loginTimer = null;
let loginProblem = null;
let updateState = { status: "idle" };
let updater = null;

const alive = (window) => Boolean(window) && !window.isDestroyed();

/* ----------------------------------------------------------------- displays */

const findDisplay = (saved) =>
  displayRules.findDisplay(
    screen.getAllDisplays(),
    saved,
    screen.getPrimaryDisplay(),
  );

const describeDisplay = (display) =>
  displayRules.describeDisplay(screen.getAllDisplays(), display);

/* ------------------------------------------------------------------ window */

function rendererUrl() {
  const url = pathToFileURL(path.join(__dirname, "..", "index.html"));
  url.search = new URLSearchParams({
    host: config.frigateHost,
    idle: String(config.idleReturnSeconds),
  }).toString();
  return url.href;
}

// the escape shortcut drops out of full screen without touching the saved
// mode, so an unattended wall goes back to kiosk on its next start rather
// than staying however someone left it
const effectiveMode = () => (escaped ? "window" : config.windowMode);
const isKiosk = () => effectiveMode() === "kiosk";
const isImmersive = () => effectiveMode() !== "window";

// a plain window belongs inside the work area, or it sits with its title bar
// against the top edge and its bottom behind the taskbar
const windowBounds = (display) =>
  isImmersive() ? display.bounds : display.workArea;

// what a placement depends on. A full screen window has to follow its monitor
// to a new resolution; a plain one is left where someone dragged it
const windowState = (display) =>
  JSON.stringify([
    display.id,
    effectiveMode(),
    config.alwaysOnTop,
    isImmersive() && display.bounds,
  ]);

/**
 * Windows rebuilds the taskbar button when the window enters full screen and
 * when it is shown, so asking once does not hold. It is re-asserted after
 * every transition that resets it, and the constructor is given the same
 * answer so the button is never created in the first place.
 */
function applyTaskbarButton() {
  if (!alive(win)) return;
  win.setSkipTaskbar(isKiosk());
}

function applyWindowSettings() {
  if (!alive(win)) return;

  // a queued placement is about to fight this one, and its display was
  // resolved from a monitor list that has since changed. The window has
  // already left full screen for it, though, and may still be on its way out
  const interrupted = placeTimer !== null;
  clearTimeout(placeTimer);
  placeTimer = null;

  const display = findDisplay(config.display);

  // Six things call this, including every settings save and all three screen
  // events. Without this guard each one is a full exit and re-enter of kiosk,
  // so saving an unrelated setting cycles the wall and the startup pass shows
  // it as a bordered window for the length of the transition.
  if (
    placed === windowState(display) &&
    screen.getDisplayMatching(win.getBounds()).id === display.id
  ) {
    return;
  }

  const wasImmersive = interrupted || win.isKiosk() || win.isFullScreen();

  // from here until place() runs the window is nowhere in particular, so a
  // call that arrives in between must not find the old answer and stop
  placed = null;

  // a fullscreen window cannot be moved, so it has to come out first
  win.setKiosk(false);
  win.setFullScreen(false);
  win.setAlwaysOnTop(config.alwaysOnTop, "screen-saver");

  const place = () => {
    placeTimer = null;
    if (!alive(win)) return;

    // resolved again rather than captured: a monitor that was still settling
    // when this was queued reports different bounds by the time it runs
    const target = findDisplay(config.display);
    win.setBounds(windowBounds(target));

    if (isKiosk()) {
      win.setKiosk(true);
    } else if (isImmersive()) {
      win.setFullScreen(true);
    }

    applyTaskbarButton();
    placed = windowState(target);
    raiseSettings();
  };

  // leaving fullscreen is not instant on Windows, and a move issued in the
  // same tick is dropped, which is how a window ends up on the wrong monitor
  if (wasImmersive) placeTimer = setTimeout(place, 150);
  else place();
}

function createWindow() {
  const display = findDisplay(config.display);

  win = new BrowserWindow({
    ...windowBounds(display),
    backgroundColor: "#07080a",
    autoHideMenuBar: true,
    show: false,
    skipTaskbar: isKiosk(),
    icon: path.join(__dirname, "icon.png"),
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });

  // entering full screen is one of the transitions that puts the button back
  win.on("enter-full-screen", applyTaskbarButton);

  win.once("ready-to-show", () => {
    applyWindowSettings();
    win.show();
    // showing is the other transition that puts the button back
    applyTaskbarButton();
    raiseSettings();
  });

  // a dead renderer takes the wall down with it, so bring it back. Not at
  // once: whatever killed it may still be there, and this must not spin
  win.webContents.on("render-process-gone", () => {
    setTimeout(loadRenderer, RELOAD_AFTER_CRASH_MS);
  });

  // nothing should ever navigate this window
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  // Alt+F4 would otherwise take the wall down for good, since there is nothing
  // to restart it. Quitting from the tray still works, because app.quit() sets
  // quitting first.
  win.on("close", (event) => {
    if (isKiosk() && !quitting) event.preventDefault();
  });

  win.on("closed", () => {
    win = null;
    placed = null;
  });

  loadRenderer();
}

/** The wall can be closed while the settings window keeps the app running. */
function ensureWindow() {
  if (!alive(win)) createWindow();
}

/* ------------------------------------------------------------------- login */

const RELOAD_AFTER_CRASH_MS = 3000;
const LOGIN_RETRY_MS = 5000;
const LOGIN_RETRY_MAX_MS = 60000;
// a Frigate session lasts 24 hours unless configured otherwise
const LOGIN_RENEW_MS = 6 * 60 * 60 * 1000;

/**
 * Load the wall, logging in first if it is pointed at Frigate's TLS port.
 *
 * Awaited rather than fired alongside: the renderer opens its sockets as soon
 * as it parses, and a cookie that arrives after that is a cookie the handshake
 * did not carry.
 *
 * Every reload goes through here, never win.reload(), so that each one also
 * renews the session. Only the newest call counts: a save can overtake a login
 * that is still waiting for its answer.
 */
async function loadRenderer() {
  const generation = ++loadGeneration;
  clearTimeout(loginTimer);

  await keepSignedIn(generation, LOGIN_RETRY_MS);

  // loaded even without a session, so the wall can say that it is trying
  if (generation === loadGeneration && alive(win)) win.loadURL(rendererUrl());
}

/**
 * Log in now, and again later: soon if Frigate did not answer, which is usual
 * for a wall PC that boots faster than Frigate does, and well before the
 * session runs out if it did.
 *
 * The page needs no telling. Its sockets keep reconnecting, and carry the new
 * cookie as soon as there is one.
 */
async function keepSignedIn(generation, retryWait) {
  const outcome = await signIn(generation);
  if (generation !== loadGeneration) return;

  const again = (wait, nextRetryWait) => {
    loginTimer = setTimeout(
      () => keepSignedIn(generation, nextRetryWait),
      wait,
    );
  };
  if (outcome === "ready") again(LOGIN_RENEW_MS, LOGIN_RETRY_MS);
  if (outcome === "retry") {
    again(retryWait, Math.min(retryWait * 2, LOGIN_RETRY_MAX_MS));
  }
}

/**
 * Get a Frigate session into the cookie jar, if this address needs one.
 *
 * The renderer runs at file://, so a wss:// socket to Frigate is cross-site and
 * Chromium would drop a cookie without an explicit SameSite. We own the cookie
 * jar, so it is stored with sameSite "no_restriction".
 *
 * @returns {Promise<"ready" | "not-needed" | "retry" | "rejected">}
 */
async function signIn(generation) {
  const address = parseAddress(config.frigateHost);
  const { frigateUser, frigatePassword } = config;

  // port 5000 needs no login, and sending credentials to it in the clear would
  // be a worse default than not being logged in
  if (!address?.secure || !frigateUser || !frigatePassword) {
    setLoginProblem(null);
    return "not-needed";
  }

  const result = await frigate.login(address, frigateUser, frigatePassword);
  if (generation !== loadGeneration) return "retry";

  setLoginProblem(result.ok ? null : result.message);
  if (!result.ok) return result.rejected ? "rejected" : "retry";

  try {
    await session.defaultSession.cookies.set({
      ...result.cookie,
      url: `https://${address.host}`,
      secure: true,
      httpOnly: true,
      sameSite: "no_restriction",
    });
  } catch (err) {
    setLoginProblem(`Could not store the Frigate session (${err.message})`);
    return "rejected";
  }
  return "ready";
}

function setLoginProblem(message) {
  if (message) console.warn("frigate login:", message);
  loginProblem = message;
  sendToSettings("source:problem", sourceProblem());
}

const sourceProblem = () => addressProblem(config) ?? loginProblem;

/* ---------------------------------------------------------------- settings */

function applyPowerSave() {
  const wanted = config.keepDisplayAwake;

  if (wanted && blockerId === null) {
    blockerId = powerSaveBlocker.start("prevent-display-sleep");
  } else if (!wanted && blockerId !== null) {
    powerSaveBlocker.stop(blockerId);
    blockerId = null;
  }
}

function applyAutoStart() {
  // not meaningful unpackaged, and would register the electron binary itself
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: config.autoStart });
}

function toggleEscape() {
  // nothing to leave, and flipping it anyway would hold back the next mode
  // chosen in the settings
  if (config.windowMode === "window") return;
  escaped = !escaped;
  applyWindowSettings();
  buildTrayMenu();
}

function applyHotkey() {
  globalShortcut.unregisterAll();
  hotkeyProblem = null;
  const hotkey = config.escapeHotkey;
  if (!hotkey) return;

  if (!isUsableHotkey(hotkey)) {
    hotkeyProblem = "invalid";
  } else {
    try {
      // false means another application got there first
      if (!globalShortcut.register(hotkey, toggleEscape)) hotkeyProblem = "taken";
    } catch {
      // a key electron cannot parse throws, and must not stop applyAll
      hotkeyProblem = "invalid";
    }
  }

  if (hotkeyProblem) console.warn(`escape shortcut ${hotkey}: ${hotkeyProblem}`);
}

function applyReloadTimer() {
  clearInterval(reloadTimer);
  reloadTimer = null;
  if (!config.reloadHours) return;

  // a page that runs for months leaks somewhere; reloading it is cheap
  reloadTimer = setInterval(
    () => {
      if (alive(win)) loadRenderer();
    },
    config.reloadHours * 60 * 60 * 1000,
  );
}

function applyAll() {
  applyWindowSettings();
  applyPowerSave();
  applyAutoStart();
  applyHotkey();
  applyReloadTimer();
  buildTrayMenu();
}

/* -------------------------------------------------------------------- tray */

function buildTrayMenu() {
  if (!tray) return;

  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Settings", click: openSettings },
      {
        label: "Reload",
        click: () => (alive(win) ? loadRenderer() : createWindow()),
      },
      // the shortcut can be taken by another application, so this is the
      // route out of kiosk that cannot fail to register
      ...(config.windowMode === "window"
        ? []
        : [
            {
              label: escaped ? "Back to full screen" : "Leave full screen",
              click: toggleEscape,
            },
          ]),
      {
        label: "Always on top",
        type: "checkbox",
        checked: config.alwaysOnTop,
        click: (item) => {
          config.alwaysOnTop = item.checked;
          configStore.save(config);
          applyWindowSettings();
        },
      },
      { type: "separator" },
      { label: "Quit", click: () => app.quit() },
    ]),
  );
}

function showWall() {
  if (alive(win)) win.show();
  else createWindow();
}

function createTray() {
  tray = new Tray(path.join(__dirname, "tray.png"));
  tray.setToolTip("CCTV Wall");
  tray.on("double-click", showWall);
  buildTrayMenu();
}

/* --------------------------------------------------------- settings window */

function openSettings() {
  if (alive(settingsWin)) return settingsWin.focus();

  // open on whichever screen the wall is on, and never taller than that
  // screen: the settings are worth nothing if half of them are off the bottom
  const on = alive(win)
    ? screen.getDisplayMatching(win.getBounds())
    : screen.getPrimaryDisplay();

  const width = 560;
  const height = Math.min(800, on.workAreaSize.height - 80);

  settingsWin = new BrowserWindow({
    width,
    height,
    // without these the window is centered on the primary display, so its
    // height would be computed for one monitor and shown on another
    x: Math.round(on.workArea.x + (on.workArea.width - width) / 2),
    y: Math.round(on.workArea.y + (on.workArea.height - height) / 2),
    useContentSize: true,
    title: "CCTV Wall settings",
    backgroundColor: "#0f1216",
    autoHideMenuBar: true,
    // above a kiosk window, or it opens behind the thing you want to fix
    alwaysOnTop: true,
    icon: path.join(__dirname, "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  settingsWin.on("closed", () => {
    settingsWin = null;
  });

  settingsWin.loadFile(path.join(__dirname, "settings.html"));
}

/**
 * Put the settings window back above the wall.
 *
 * Both windows ask for always-on-top, so between them the order is decided by
 * whichever was raised last, and the wall is raised on a schedule of its own:
 * ready-to-show waits for the renderer, which waits for a Frigate login, and
 * applyWindowSettings runs again every time a monitor settles. Raising the
 * settings window once when it opens is therefore not enough - on a first run
 * it opens first and is buried a moment later. Every path that raises the wall
 * calls this after it.
 */
function raiseSettings() {
  if (!alive(settingsWin)) return;
  // moveTop for the z-order, focus for the keyboard: a window can be visible
  // and still not be where typing goes
  settingsWin.moveTop();
  settingsWin.focus();
}

const sendToSettings = (channel, value) => {
  if (alive(settingsWin)) settingsWin.webContents.send(channel, value);
};

/* ----------------------------------------------------------------- updates */

const updateView = () =>
  describeUpdate({ ...updateState, packaged: app.isPackaged });

function setUpdateState(patch) {
  updateState = { ...updateState, ...patch };
  sendToSettings("update:state", updateView());
}

/**
 * electron-updater, or null when there is nothing it could do.
 *
 * Required here rather than at the top, and only once, because an unpackaged
 * run has no feed to read and no installer to run: loading it at all would be
 * to set up an updater for an app that cannot be updated.
 *
 * Both autos are off, which is the entire policy. The wall runs unattended in
 * front of a screen nobody is sitting at, so an update that downloads itself
 * or installs itself on quit is an update that takes the cameras away at a
 * moment nobody chose. Every step below is a press.
 */
function getUpdater() {
  if (!app.isPackaged) return null;
  if (updater) return updater;

  updater = require("electron-updater").autoUpdater;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;

  updater.on("update-available", (info) =>
    setUpdateState({ status: "available", version: info?.version }),
  );
  updater.on("update-not-available", () => setUpdateState({ status: "current" }));
  updater.on("download-progress", (progress) =>
    setUpdateState({ status: "downloading", percent: progress?.percent }),
  );
  updater.on("update-downloaded", (info) =>
    setUpdateState({ status: "ready", version: info?.version }),
  );
  updater.on("error", (err) =>
    setUpdateState({ status: "error", message: String(err?.message || err) }),
  );

  return updater;
}

ipcMain.handle("update:state", () => updateView());

ipcMain.handle("update:act", async (_event, action) => {
  const auto = getUpdater();
  if (!auto) return updateView();

  try {
    if (action === "check") {
      setUpdateState({ status: "checking" });
      await auto.checkForUpdates();
    } else if (action === "download") {
      setUpdateState({ status: "downloading", percent: 0 });
      await auto.downloadUpdate();
    } else if (action === "install") {
      // silent, because an installer waiting to be clicked through on a wall
      // display is an app that never comes back, and relaunched, because
      // start-with-Windows is the only other thing that would start it and it
      // is off by default
      auto.quitAndInstall(true, true);
    }
  } catch (err) {
    // these reject and emit error, so this is usually the second one to say
    // so. It is here for the one that only rejects.
    setUpdateState({ status: "error", message: String(err?.message || err) });
  }

  return updateView();
});

/* ------------------------------------------------------- settings requests */

/** Everything the settings page paints. */
function settingsView() {
  const primary = screen.getPrimaryDisplay();

  return {
    config,
    limits: configStore.LIMITS,
    version: app.getVersion(),
    // reported on open, not only after a save: a shortcut that never
    // registered is otherwise a key that silently does nothing
    hotkeyProblem,
    sourceProblem: sourceProblem(),
    // the window opens on whatever findDisplay picks, so the picker is told
    // that answer rather than restating the matching rules and drifting
    displayId: findDisplay(config.display).id,
    displays: screen.getAllDisplays().map((d, index) => ({
      id: d.id,
      label: d.label || `Display ${index + 1}`,
      width: d.bounds.width,
      height: d.bounds.height,
      primary: d.id === primary.id,
    })),
  };
}

ipcMain.handle("config:get", settingsView);

ipcMain.handle("config:save", (_event, next) => {
  const previous = config;
  config = configStore.normalize({ ...config, ...next });
  configStore.save(config);

  // a mode picked here is meant to be seen, whatever the shortcut did before
  if (config.windowMode !== previous.windowMode) escaped = false;

  // the renderer reads these at load, and the login happens on the way there
  const reload = [
    "frigateHost",
    "frigateUser",
    "frigatePassword",
    "idleReturnSeconds",
  ].some((key) => config[key] !== previous[key]);

  const hadWindow = alive(win);
  ensureWindow();
  applyAll();
  if (reload && hadWindow) loadRenderer();

  return settingsView();
});

ipcMain.handle("config:pickDisplay", (_event, id) => {
  const display = screen.getAllDisplays().find((d) => d.id === id);
  // unplugged since the list was drawn: keep what there was, and the answer
  // redraws the list
  if (display) {
    config.display = describeDisplay(display);
    configStore.save(config);
    applyWindowSettings();
  }
  return settingsView();
});

ipcMain.handle("frigate:find", (_event, host) => frigate.findFrigate(host));

/* ------------------------------------------------------------------- start */

// a second copy would fight the first one for always-on-top
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    // before startup has got that far there is no window to show yet, and one
    // is about to appear anyway
    if (config) showWall();
    // the realistic second launch is someone double-clicking the shortcut
    // again because the first one looked like it did nothing, which is exactly
    // the first run this must not bury the settings window on
    raiseSettings();
  });

  // Frigate generates its own certificate for its TLS port, so wss:// to it
  // fails verification and the socket dies with nothing a page can catch.
  // That encrypts the connection without proving who is at the other end.
  app.on("certificate-error", (event, _contents, url, _error, _cert, callback) => {
    const trusted = frigate.trustsCertificateOf(
      url,
      parseAddress(config?.frigateHost),
    );
    if (trusted) event.preventDefault();
    callback(trusted);
  });

  app
    .whenReady()
    .then(() => {
      config = configStore.load();

      // Frigate refuses a WebSocket whose Origin is not its own host, and a
      // file:// page has none, so the wall's sockets to the configured Frigate
      // carry Frigate's origin (see origin.js). Read per request, so a changed
      // host in the settings applies without a restart. A session takes one
      // such listener: anything else that needs headers belongs in this one.
      session.defaultSession.webRequest.onBeforeSendHeaders(
        { urls: ["ws://*/*", "wss://*/*"] },
        (details, callback) => {
          const origin = frigateOriginFor(
            details.url,
            parseAddress(config.frigateHost),
          );
          callback({
            requestHeaders: origin
              ? withOrigin(details.requestHeaders, origin)
              : details.requestHeaders,
          });
        },
      );

      // the default menu is installed unless one is set, and it keeps
      // Ctrl+Q, Ctrl+W, Ctrl+Shift+I and F11 live behind a hidden menu bar,
      // which is every way out of the kiosk the settings page says it closes
      Menu.setApplicationMenu(null);

      createWindow();
      createTray();

      // monitors can enumerate after the app is already up, DisplayLink
      // especially, so place the window again once things have settled.
      // Registered before applyAll so a bad setting cannot take them with it.
      screen.on("display-added", applyWindowSettings);
      screen.on("display-removed", applyWindowSettings);
      screen.on("display-metrics-changed", applyWindowSettings);
      setTimeout(applyWindowSettings, 4000);

      applyAll();

      // A first run has nowhere to connect to, and the wall can only say so.
      // After applyAll, so it ends up on top: see raiseSettings.
      if (!config.frigateHost) openSettings();
    })
    .catch((err) => {
      // a packaged windows app has no console, so an unhandled rejection here
      // is a wall that half started with nothing said about it
      console.error("startup failed:", err);
    });

  app.on("before-quit", () => {
    quitting = true;
  });

  app.on("window-all-closed", () => app.quit());

  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
    clearInterval(reloadTimer);
    clearTimeout(placeTimer);
    clearTimeout(loginTimer);
    if (blockerId !== null) powerSaveBlocker.stop(blockerId);
  });
}
