/**
 * Browser console/network log files (ADR 0353 §7.3): line format, rotation,
 * cursors, paging, and previews. Filesystem-backed, so each test owns a
 * temporary directory.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test, { after } from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  BrowserSessionLogs,
  escapeLogField,
  formatConsoleLine,
  normalizeLevel,
  previewConsoleLines,
  previewNetworkEntries,
} = await import("../electron/main/browser-agent/logs.ts");

const scratchDirs = [];
after(() => {
  for (const path of scratchDirs) rmSync(path, { recursive: true, force: true });
});

function dir() {
  const path = mkdtempSync(join(tmpdir(), "pi-browser-logs-"));
  scratchDirs.push(path);
  return path;
}

const message = (text, type = "log") => ({ type, text, timestamp: 1_700_000_000_000 });

test("console lines keep one record per line and escape separators", () => {
  assert.equal(escapeLogField("a\tb"), "a\\tb");
  assert.equal(escapeLogField("a\nb"), "a\\nb");
  assert.equal(escapeLogField("a\\b"), "a\\\\b");
  const line = formatConsoleLine(7, message("x\ty\nz", "warning"));
  assert.equal(line, "7\t1700000000000\twarn\tx\\ty\\nz");
  assert.equal(line.split("\n").length, 1);
});

test("levels are normalized to the five filter values", () => {
  assert.equal(normalizeLevel("warning"), "warn");
  assert.equal(normalizeLevel("assert"), "error");
  assert.equal(normalizeLevel("verbose"), "debug");
  assert.equal(normalizeLevel("table"), "log");
});

test("the preview prefers errors and warnings over ordinary lines", () => {
  const lines = [
    "1\t1\tlog\ta",
    "2\t1\terror\tboom",
    "3\t1\tlog\tb",
    "4\t1\twarn\tcareful",
  ];
  assert.deepEqual(previewConsoleLines(lines), [
    "2\t1\terror\tboom",
    "4\t1\twarn\tcareful",
  ]);
  // With nothing interesting, the tail is still worth showing.
  assert.deepEqual(previewConsoleLines(["1\t1\tlog\ta"]), ["1\t1\tlog\ta"]);
});

test("network preview ranks failures above slow and ordinary requests", () => {
  const entries = [
    { method: "GET", url: "/ok" },
    { method: "GET", url: "/slow", durationMs: 2_500 },
    { method: "GET", url: "/bad", status: 500 },
    { method: "GET", url: "/gone", failed: "net::ERR_ABORTED" },
  ];
  assert.deepEqual(
    previewNetworkEntries(entries).map((entry) => entry.url),
    ["/bad", "/gone"],
  );
  assert.deepEqual(
    previewNetworkEntries([{ method: "GET", url: "/slow", durationMs: 3_000 }]).map(
      (entry) => entry.url,
    ),
    ["/slow"],
  );
});

test("append writes the file and pages by cursor, offset, and level", () => {
  const logs = new BrowserSessionLogs(dir());
  for (let index = 0; index < 6; index += 1) {
    logs.appendConsole(message(`line ${index}`, index === 2 ? "error" : "log"));
  }
  const all = logs.readConsole({});
  assert.equal(all.totalLines, 6);
  assert.equal(all.lines.length, 6);
  assert.equal(all.lines[0].split("\t")[0], "1");

  const afterThree = logs.readConsole({ since: 3 });
  assert.deepEqual(
    afterThree.lines.map((line) => line.split("\t")[3]),
    ["line 3", "line 4", "line 5"],
  );

  const onlyErrors = logs.readConsole({ level: "error" });
  assert.equal(onlyErrors.lines.length, 1);
  assert.match(onlyErrors.lines[0], /line 2/);

  const paged = logs.readConsole({ offset: 4, limit: 1 });
  assert.equal(paged.lines.length, 1);
  assert.match(paged.lines[0], /line 4/);
});

test("a restarted session continues the sequence instead of reusing it", () => {
  const path = dir();
  const first = new BrowserSessionLogs(path);
  first.appendConsole(message("a"));
  first.appendConsole(message("b"));
  // A second instance stands in for a new app run against the same scratch dir.
  const second = new BrowserSessionLogs(path);
  second.appendConsole(message("c"));
  const lines = second.readConsole({}).lines;
  assert.deepEqual(
    lines.map((line) => line.split("\t")[0]),
    ["1", "2", "3"],
  );
  assert.deepEqual(second.readConsole({ since: 2 }).lines.length, 1);
});

test("the console log rotates to .1 and keeps the readable tail", () => {
  const logs = new BrowserSessionLogs(dir(), { consoleMaxBytes: 120 });
  for (let index = 0; index < 20; index += 1) {
    logs.appendConsole(message(`message number ${index} with some padding`));
  }
  const page = logs.readConsole({});
  assert.equal(page.rotated, true);
  assert.ok(page.totalLines > 0);
  // The newest message survives rotation and stays addressable.
  assert.match(page.lines.at(-1), /message number 19/);
});

test("network entries round-trip as JSON lines and page by index", () => {
  const logs = new BrowserSessionLogs(dir());
  logs.appendNetwork({ method: "GET", url: "/a" });
  logs.appendNetwork({ method: "POST", url: "/b", status: 201, durationMs: 12 });
  logs.appendNetwork({ method: "GET", url: "/c", failed: "net::ERR_FAILED" });

  const page = logs.readNetwork({ limit: 10 });
  assert.equal(page.totalLines, 3);
  assert.deepEqual(
    page.entries.map((entry) => entry.url),
    ["/a", "/b", "/c"],
  );
  assert.deepEqual(page.entries[1], {
    method: "POST",
    url: "/b",
    status: 201,
    durationMs: 12,
  });
  assert.deepEqual(
    logs.readNetwork({ since: 2 }).entries.map((entry) => entry.url),
    ["/c"],
  );
  // A torn final line (crash mid-write) is skipped, not fatal.
  const { network } = logs.paths();
  writeFileSync(network, `${readFileSync(network, "utf8")}{"torn":\n`);
  assert.equal(logs.readNetwork({}).totalLines, 3);
});

test("clearing removes both files and resets the cursor", () => {
  const logs = new BrowserSessionLogs(dir());
  logs.appendConsole(message("a"));
  logs.appendNetwork({ method: "GET", url: "/a" });
  logs.clear();
  const page = logs.readConsole({});
  assert.equal(page.totalLines, 0);
  assert.equal(logs.readNetwork({}).totalLines, 0);
  logs.appendConsole(message("b"));
  assert.equal(logs.readConsole({}).lines[0].split("\t")[0], "1");
});
