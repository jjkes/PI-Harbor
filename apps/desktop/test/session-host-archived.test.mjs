import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { decorateSessions } = await import("../src/stores/helpers/store-helpers.ts");

function session(id, overrides = {}) {
  return {
    id,
    title: id,
    mode: "agent",
    permissionMode: "ask",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

test("decorateSessions hides a session archived on the Host even without local metadata", () => {
  const decorated = decorateSessions(
    [
      session("host-archived", { archived: true }),
      session("local-archived"),
      session("active"),
    ],
    { "local-archived": { archived: true } },
  );
  assert.deepEqual(decorated.map((row) => [row.id, row.archived]), [
    ["host-archived", true],
    ["local-archived", true],
    ["active", false],
  ]);
});
