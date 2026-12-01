/**
 * Canonical key-chord parsing for the Browser tool's `press_key` action
 * (ADR 0353 §6.2). Pure: it only turns tokens into one CDP keyboard event.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { parseKeyChord } = await import("../electron/main/browser-keys.ts");

test("named keys carry their virtual key code", () => {
  assert.deepEqual(parseKeyChord(["ENTER"]), {
    key: "Enter",
    code: "Enter",
    virtualKeyCode: 13,
    text: "\r",
    modifiers: 0,
  });
  // Names are case-insensitive and aliased on the way in.
  assert.equal(parseKeyChord(["esc"]).virtualKeyCode, 27);
  assert.equal(parseKeyChord(["Up"]).key, "ArrowUp");
  assert.equal(parseKeyChord(["PageDown"]).key, "PageDown");
});

test("modifiers become the CDP bitmask in any order", () => {
  // Alt=1, Ctrl=2, Meta=4, Shift=8.
  assert.equal(parseKeyChord(["CTRL", "C"]).modifiers, 2);
  assert.equal(parseKeyChord(["shift", "ctrl", "T"]).modifiers, 10);
  assert.equal(parseKeyChord(["META", "ALT", "SHIFT", "A"]).modifiers, 13);
});

test("a single string splits on plus and keeps the last key", () => {
  const chord = parseKeyChord(["CTRL+SHIFT+Enter"]);
  assert.equal(chord.key, "Enter");
  assert.equal(chord.modifiers, 10);
  assert.equal(parseKeyChord(["cmd+k"]).modifiers, 4);
});

test("printable characters become text events with a derived code", () => {
  const letter = parseKeyChord(["a"]);
  assert.equal(letter.key, "a");
  assert.equal(letter.code, "KeyA");
  assert.equal(letter.text, "a");
  assert.equal(letter.virtualKeyCode, 65);

  const digit = parseKeyChord(["7"]);
  assert.equal(digit.code, "Digit7");
  assert.equal(digit.text, "7");
});

test("a chord with no key, or an unknown name, is rejected", () => {
  assert.throws(() => parseKeyChord([]), /one non-modifier key/);
  assert.throws(() => parseKeyChord(["CTRL", "SHIFT"]), /one non-modifier key/);
  assert.throws(() => parseKeyChord(["F13"]), /unknown key "F13"/);
  // Two named keys are a malformed chord; the last one wins rather than the
  // parser guessing which was meant.
  assert.equal(parseKeyChord(["Enter", "Tab"]).key, "Tab");
});
