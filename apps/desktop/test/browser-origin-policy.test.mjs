/**
 * Origin policy for page-mutating actions (ADR 0353 §9.3): loopback by default,
 * user-added origins later, and a per-action verdict because any navigation can
 * move the page.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  MUTATING_BROWSER_ACTIONS,
  effectiveOriginRules,
  mutationOriginVerdict,
  needsOriginVerdict,
} = await import("../electron/main/browser-agent/origin-policy.ts");

test("the default rules admit loopback on any port and nothing else", () => {
  assert.equal(mutationOriginVerdict("http://localhost:5173/app").ok, true);
  assert.equal(mutationOriginVerdict("http://127.0.0.1:8080/").ok, true);
  const remote = mutationOriginVerdict("https://example.com/login");
  assert.equal(remote.ok, false);
  assert.equal(remote.origin, "https://example.com");
  assert.match(remote.message, /limited to approved origins/);
  assert.match(remote.message, /ask the user to add this origin/);
});

test("a blank tab has no origin and is therefore not remote", () => {
  assert.deepEqual(mutationOriginVerdict(""), { ok: true, origin: null });
  assert.deepEqual(mutationOriginVerdict("about:blank"), { ok: true, origin: null });
  // A workspace file page has no http origin either.
  assert.equal(mutationOriginVerdict("file:///tmp/page.html").ok, true);
});

test("lookalike hosts do not borrow loopback's verdict", () => {
  assert.equal(mutationOriginVerdict("http://localhost.evil.com:5173/").ok, false);
  assert.equal(mutationOriginVerdict("http://user:pass@localhost:5173/").ok, false);
  assert.equal(mutationOriginVerdict("https://127.0.0.1.evil.com/").ok, false);
});

test("user-added rules extend the defaults instead of replacing them", () => {
  const rules = effectiveOriginRules(["https://staging.example.com"]);
  assert.equal(mutationOriginVerdict("http://localhost:3000/", rules).ok, true);
  assert.equal(mutationOriginVerdict("https://staging.example.com/app", rules).ok, true);
  assert.equal(mutationOriginVerdict("https://other.example.com/", rules).ok, false);

  // No session rules means exactly the built-in set.
  assert.deepEqual(effectiveOriginRules(undefined), effectiveOriginRules([]));
});

test("only page-mutating actions need a verdict", () => {
  for (const action of ["click", "fill", "type", "press_key", "evaluate", "cdp"]) {
    assert.equal(needsOriginVerdict(action), true, action);
  }
  for (const action of [
    "navigate",
    "snapshot",
    "screenshot",
    "console",
    "network",
    "wait_for",
    "tabs",
    "dev_servers",
    "back",
    "forward",
    "reload",
  ]) {
    assert.equal(needsOriginVerdict(action), false, action);
  }
  assert.deepEqual(MUTATING_BROWSER_ACTIONS, [
    "click",
    "fill",
    "type",
    "press_key",
    "select_option",
    "set_checked",
    "evaluate",
    "cdp",
    "scroll",
    "hover",
    "styles",
  ]);
});
