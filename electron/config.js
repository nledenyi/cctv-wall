"use strict";

const fs = require("fs");
const path = require("path");
const { app } = require("electron");
const { normalizeAddress } = require("./address");

const DEFAULTS = {
  // empty on purpose: it is how first run is recognised, see main.js
  frigateHost: "",
  // only needed for Frigate's TLS port, which requires a login on a stock
  // install. Stored as typed, in a plain file: see the note in settings.html
  frigateUser: "",
  frigatePassword: "",
  // modest on purpose. These are what runs when there is no saved config, and
  // no saved config means nobody has set this up yet: there is no host, so
  // there is no wall to show, and the only thing on screen worth reaching is
  // the settings window. A full screen window pinned above everything is the
  // wrong shape for that, and it is the shape that is hardest to get out of.
  // The saved config decides every run after the first one.
  alwaysOnTop: false,
  // window | fullscreen | kiosk, in increasing order of how stuck you are
  windowMode: "window",
  autoStart: false,
  keepDisplayAwake: true,
  escapeHotkey: "Control+Shift+Q",
  idleReturnSeconds: 60,
  reloadHours: 12,
  // what the chosen monitor looked like, not its id: see main.js findDisplay
  display: null,
};

// setInterval clamps a delay over about 24.8 days to 1ms, so an hours value
// with nothing holding it down turns into a continuous reload loop
const LIMITS = { reloadHours: 168, idleReturnSeconds: 86400 };

const file = () => path.join(app.getPath("userData"), "config.json");

const clamp = (value, max) =>
  Math.min(Math.max(Math.round(Number(value) || 0), 0), max);

const MODES = ["window", "fullscreen", "kiosk"];

/**
 * Fold the old fullscreen and kiosk booleans into one mode.
 *
 * They overlapped: kiosk forced full screen, so "kiosk on, full screen off"
 * was a state you could save that meant nothing. Kiosk wins, which is what
 * the code did with them anyway.
 */
function migrate(saved, config) {
  // read the saved file, not the merged result: the defaults always supply a
  // valid windowMode, so merging first hides the fact that the file had none
  if (!MODES.includes(saved.windowMode)) {
    config.windowMode = saved.kiosk
      ? "kiosk"
      : saved.fullscreen === false
        ? "window"
        : "fullscreen";
  }

  // it stopped quitting and started letting you out of kiosk, so the name
  // was describing something it no longer did
  if (typeof saved.escapeHotkey !== "string" && saved.quitHotkey) {
    config.escapeHotkey = saved.quitHotkey;
  }

  return config;
}

/**
 * Make a config safe to run with, wherever it came from: the settings window,
 * or a file that was edited by hand. Keys that are not settings are dropped.
 */
function normalize(input) {
  const config = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    config[key] = input[key] ?? fallback;
  }

  for (const [key, max] of Object.entries(LIMITS)) {
    config[key] = clamp(config[key], max);
  }
  if (!MODES.includes(config.windowMode)) {
    config.windowMode = DEFAULTS.windowMode;
  }
  config.frigateHost = normalizeAddress(config.frigateHost);
  // not the password: a space at the end of one can be deliberate
  config.frigateUser = String(config.frigateUser).trim();
  config.escapeHotkey = String(config.escapeHotkey).trim();
  return config;
}

/**
 * The saved config, or the defaults when there is none.
 *
 * A file that cannot be used is not worth refusing to start over, but it is
 * not a first run either: it holds an address and a login somebody typed, and
 * the next save would replace it. So it is moved aside first.
 */
function load() {
  let text;
  try {
    text = fs.readFileSync(file(), "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") console.warn("config not readable:", err.message);
    return { ...DEFAULTS };
  }

  try {
    // Notepad has been known to save a byte order mark, which JSON refuses
    const saved = JSON.parse(text.replace(/^\uFEFF/, ""));
    return normalize(migrate(saved, { ...DEFAULTS, ...saved }));
  } catch (err) {
    console.warn(`config not usable, kept as ${file()}.bad:`, err.message);
    try {
      fs.renameSync(file(), `${file()}.bad`);
    } catch (renameErr) {
      console.warn("could not move it aside:", renameErr.message);
    }
    return { ...DEFAULTS };
  }
}

/** Written beside the real file and swapped in, so a power cut loses nothing. */
function save(config) {
  const text = JSON.stringify(config, null, 2);
  const temporary = `${file()}.tmp`;

  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(temporary, text);
  try {
    fs.renameSync(temporary, file());
  } catch (err) {
    // Windows refuses while something, a virus scanner usually, has it open
    console.warn("could not swap the config in, writing it:", err.message);
    fs.writeFileSync(file(), text);
  }
}

module.exports = { load, save, normalize, LIMITS };
