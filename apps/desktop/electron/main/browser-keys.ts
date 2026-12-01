/**
 * Canonical key chords for the browser tool's `press_key` action (ADR 0353
 * section 6.2).
 *
 * Kept apart from the CDP session because it is pure: tokens in, one keyboard
 * event out. The session only forwards the result to `Input.dispatchKeyEvent`.
 */

/** One keyboard event derived from canonical chord tokens. */
export type KeyChord = {
  key: string;
  code: string;
  virtualKeyCode: number;
  text?: string;
  modifiers: number;
};

const MODIFIER_BITS: Record<string, number> = {
  ctrl: 2,
  control: 2,
  alt: 1,
  option: 1,
  shift: 8,
  meta: 4,
  cmd: 4,
  command: 4,
  super: 4,
};

const NAMED_KEYS: Record<string, Omit<KeyChord, "modifiers">> = {
  enter: { key: "Enter", code: "Enter", virtualKeyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", virtualKeyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", virtualKeyCode: 9, text: "\t" },
  escape: { key: "Escape", code: "Escape", virtualKeyCode: 27 },
  esc: { key: "Escape", code: "Escape", virtualKeyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", virtualKeyCode: 8 },
  delete: { key: "Delete", code: "Delete", virtualKeyCode: 46 },
  space: { key: " ", code: "Space", virtualKeyCode: 32, text: " " },
  insert: { key: "Insert", code: "Insert", virtualKeyCode: 45 },
  home: { key: "Home", code: "Home", virtualKeyCode: 36 },
  end: { key: "End", code: "End", virtualKeyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", virtualKeyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", virtualKeyCode: 34 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", virtualKeyCode: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", virtualKeyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", virtualKeyCode: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", virtualKeyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", virtualKeyCode: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", virtualKeyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", virtualKeyCode: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", virtualKeyCode: 39 },
};

/**
 * Parse canonical chord tokens (`["CTRL", "SHIFT", "Enter"]`, or one
 * `"CTRL+Enter"` string) into one keyboard event. The last non-modifier token
 * is the key; a single character is typed as text so the page sees a real
 * printable key rather than a raw key code.
 */
export function parseKeyChord(keys: readonly string[]): KeyChord {
  let modifiers = 0;
  const tokens: string[] = [];
  for (const raw of keys) {
    for (const token of String(raw).split("+")) {
      const trimmed = token.trim();
      if (trimmed) tokens.push(trimmed);
    }
  }
  const named: string[] = [];
  for (const token of tokens) {
    const bit = MODIFIER_BITS[token.toLowerCase()];
    if (bit === undefined) {
      named.push(token);
    } else {
      modifiers |= bit;
    }
  }
  const keyToken = named[named.length - 1];
  if (!keyToken) {
    throw Object.assign(
      new Error("press_key needs one non-modifier key"),
      { code: "INVALID_ARGUMENT" },
    );
  }
  const known = NAMED_KEYS[keyToken.toLowerCase()];
  if (known) return { ...known, modifiers };
  if ([...keyToken].length !== 1) {
    throw Object.assign(
      new Error(`unknown key "${keyToken}"; use a single character or a named key`),
      { code: "INVALID_ARGUMENT" },
    );
  }
  const code = /[a-z]/i.test(keyToken)
    ? `Key${keyToken.toUpperCase()}`
    : /[0-9]/.test(keyToken)
      ? `Digit${keyToken}`
      : "";
  return {
    key: keyToken,
    code,
    virtualKeyCode: keyToken.toUpperCase().charCodeAt(0),
    text: keyToken,
    modifiers,
  };
}
