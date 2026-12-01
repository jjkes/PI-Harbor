/**
 * Style inspection helpers (ADR 0353 §6.2 `styles`): the CDP computed-style
 * array becomes a property map, and matched rules become selectors.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { computedStyleRecord, matchedSelectors } = await import(
  "../electron/main/browser-cdp.ts"
);

test("a computed style array becomes a property map", () => {
  const record = computedStyleRecord([
    { name: "display", value: "flex" },
    { name: "gap", value: "8px" },
    { name: "gap", value: "12px" },
    { name: "color" },
    { value: "red" },
  ]);
  assert.deepEqual(record, { display: "flex", gap: "12px" });
  assert.deepEqual(computedStyleRecord(undefined), {});
});

test("matched rules yield de-duplicated, trimmed selectors in order", () => {
  const selectors = matchedSelectors([
    { rule: { selectorList: { text: ".card" } } },
    { rule: { selectorList: { text: "  .card  " } } },
    { rule: { selectorList: { text: "#app > .card:hover" } } },
    { rule: { selectorList: {} } },
    {},
  ]);
  assert.deepEqual(selectors, [".card", "#app > .card:hover"]);
  assert.deepEqual(matchedSelectors(undefined), []);
});
