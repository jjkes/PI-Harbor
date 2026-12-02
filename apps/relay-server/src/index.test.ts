import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRelayConfig } from "./config.js";
import { SCHEMA_VERSION, SchemaVersionError } from "./db/migrations.js";
import { openConnection } from "./db/sqlite.js";
import { RELAY_DB_FILE, type RelayRuntime, startRelay } from "./index.js";

const dirs: string[] = [];
const runtimes: RelayRuntime[] = [];

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-start-"));
  dirs.push(dir);
  return dir;
}

function start(dataDir: string): RelayRuntime {
  const runtime = startRelay(
    loadRelayConfig({ RELAY_PUBLIC_URL: "https://relay.example.com", RELAY_DATA_DIR: dataDir }),
  );
  runtimes.push(runtime);
  return runtime;
}

function storedVersion(dataDir: string): number {
  const conn = openConnection(join(dataDir, RELAY_DB_FILE));
  try {
    return Number(conn.prepare("SELECT version FROM schema_version").get()?.version);
  } finally {
    conn.close();
  }
}

describe("startRelay", () => {
  it("creates the data directory and a migrated database", () => {
    const dataDir = join(tempDir(), "data");
    const runtime = start(dataDir);
    expect(runtime.migration).toEqual({ from: 0, to: SCHEMA_VERSION });
    expect(existsSync(join(dataDir, RELAY_DB_FILE))).toBe(true);
    expect(runtime.db.tx("deferred", () => 42)).toBe(42);
  });

  it("starts again on its own database without migrating", () => {
    const dataDir = tempDir();
    start(dataDir).close();
    expect(start(dataDir).migration).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
  });

  it("refuses to start on a database newer than the code and leaves it untouched", () => {
    const dataDir = tempDir();
    start(dataDir).close();
    const conn = openConnection(join(dataDir, RELAY_DB_FILE));
    conn.prepare("UPDATE schema_version SET version = ?").run(SCHEMA_VERSION + 1);
    conn.close();

    expect(() => start(dataDir)).toThrow(SchemaVersionError);
    expect(storedVersion(dataDir)).toBe(SCHEMA_VERSION + 1);
  });

  it("refuses a data directory that is not a directory", () => {
    const file = join(tempDir(), "not-a-directory");
    writeFileSync(file, "");
    expect(() => start(file)).toThrow(/RELAY_DATA_DIR is not a writable directory/);
  });

  it("closes once", () => {
    const runtime = start(tempDir());
    runtime.close();
    expect(() => runtime.close()).not.toThrow();
    expect(() => runtime.db.tx("deferred", () => 1)).toThrow();
  });
});
