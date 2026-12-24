"use strict";

const MODIFIERS = new Set(
  "command cmd control ctrl commandorcontrol cmdorctrl alt option altgr shift super meta".split(
    " ",
  ),
);

/**
 * Whether a shortcut says what it was meant to say.
 *
 * Electron ignores a modifier it does not know rather than refusing it, so
 * "Ctrl+Shft+Q" registers as Ctrl+Q and is then taken from every application
 * on the machine. A lone letter would be worse still.
 */
function isUsableHotkey(text) {
  const parts = text.split("+").map((part) => part.trim().toLowerCase());
  const key = parts.pop();

  if (!key || MODIFIERS.has(key)) return false;
  if (!parts.every((part) => MODIFIERS.has(part))) return false;
  return parts.length > 0 || key.length > 1;
}

module.exports = { isUsableHotkey };
