/**
 * Per-project browser storage partitions (ADR 0353 §8.2): cookies and storage
 * must not cross projects, and a scratch session's partition must not outlive
 * the app run.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  LEGACY_BROWSER_PARTITION,
  browserPartitionFor,
  forgetScratchPartition,
} = await import("../electron/main/browser-partition.ts");

const read = (path) => readFileSync(new URL(`../electron/main/${path}`, import.meta.url), "utf8");

test("a project gets one stable, opaque partition", () => {
  const first = browserPartitionFor("/Users/me/projects/alpha", "s1");
  const again = browserPartitionFor("/Users/me/projects/alpha", "s2");
  assert.equal(first, again);
  assert.match(first, /^persist:browser-[0-9a-f]{16}$/);
  // The path itself must never appear in the partition name.
  assert.doesNotMatch(first, /alpha/);
});

test("different projects never share a partition", () => {
  const alpha = browserPartitionFor("/Users/me/projects/alpha", "s1");
  const beta = browserPartitionFor("/Users/me/projects/beta", "s1");
  assert.notEqual(alpha, beta);
});

test("a scratch session gets an ephemeral partition, stable across its tabs", () => {
  const first = browserPartitionFor(null, "scratch-1");
  assert.match(first, /^ephemeral:browser-[0-9a-f-]{36}$/);
  assert.equal(browserPartitionFor(undefined, "scratch-1"), first);
  assert.notEqual(browserPartitionFor(null, "scratch-2"), first);
  forgetScratchPartition("scratch-1");
  assert.notEqual(browserPartitionFor(null, "scratch-1"), first);
});

test("the pane receives the session's partition and nothing else", () => {
  // Wiring guard: the partition has to reach the WebContentsView, and the host
  // has to derive it per session rather than from a module constant.
  assert.match(read("browser-view.ts"), /partition: this\.partition/);
  assert.match(read("browser-host.ts"), /partitionFor\?\.\(sessionId\)/);
  assert.match(
    read("services/plugin-services.ts"),
    /partitionFor: \(sessionId\) =>\s*browserPartitionFor/,
  );
  assert.equal(LEGACY_BROWSER_PARTITION, "persist:work-browser");
});
