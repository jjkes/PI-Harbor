/**
 * Downloads are denied in the work-panel browser (ADR 0353 §8.3). The guard is
 * installed once per session partition and cancels every item before it can
 * touch the disk.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { denyDownloads } = await import("../electron/main/browser-downloads.ts");

function fakeSession() {
  const handlers = {};
  return {
    session: {
      on(event, handler) {
        handlers[event] = handler;
      },
    },
    handlers,
  };
}

test("a download is cancelled before it reaches the disk", () => {
  const { session, handlers } = fakeSession();
  denyDownloads(session);
  assert.equal(typeof handlers["will-download"], "function");

  const calls = [];
  const event = { preventDefault: () => calls.push("preventDefault") };
  const item = {
    getURL: () => "http://localhost:5173/export.csv",
    cancel: () => calls.push("cancel"),
  };
  handlers["will-download"](event, item);
  assert.deepEqual(calls, ["preventDefault", "cancel"]);
});

test("the guard installs once per partition, not once per view", () => {
  const { session, handlers } = fakeSession();
  let registrations = 0;
  const counting = {
    on(event, handler) {
      if (event === "will-download") registrations += 1;
      handlers[event] = handler;
    },
  };
  denyDownloads(counting);
  denyDownloads(counting);
  denyDownloads(session);
  denyDownloads(session);
  assert.equal(registrations, 1);
});
