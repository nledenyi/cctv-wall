"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { isUsableHotkey } = require("./hotkey");

test("ordinary shortcuts are usable", () => {
  for (const text of ["Control+Shift+Q", "ctrl + alt + k", "F11", "Alt+Plus"]) {
    assert.equal(isUsableHotkey(text), true, text);
  }
});

test("a mistyped modifier, a bare letter or no key is not", () => {
  for (const text of ["Ctrl+Shft+Q", "Strg+Q", "Q", "Ctrl+", "Ctrl+Shift", ""]) {
    assert.equal(isUsableHotkey(text), false, text);
  }
});
