import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRelayConfig } from "./config.js";
import { SCHEMA_VERSION, SchemaVersionError } from "./db/migrations.js";
import { createPostgresDb, type RelayDb } from "./db/postgres.js";
import { createTestSchema, TEST_DATABASE_URL, type TestSchema } from "./db/test-support.js";
import { type RelayRuntime, startRelay } from "./index.js";

const dirs: string[] = [];
const schemas: TestSchema[] = [];
const runtimes: RelayRuntime[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const schema of schemas.splice(0)) await schema.drop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-start-"));
  dirs.push(dir);
  return dir;
}

async function configFor(dataDir: string): Promise<{ dataDir: string; databaseUrl: string }> {
  const schema = await createTestSchema();
  schemas.push(schema);
  return { dataDir, databaseUrl: schema.databaseUrl };
}

async function start(dataDir: string, databaseUrl: string): Promise<RelayRuntime> {
  const runtime = await startRelay(
    loadRelayConfig({ RELAY_PUBLIC_URL: "https://relay.example.com", RELAY_DATA_DIR: dataDir, RELAY_DATABASE_URL: databaseUrl }),
  );
  runtimes.push(runtime);
  return runtime;
}

async function withDb<T>(databaseUrl: string, run: (db: RelayDb) => Promise<T>): Promise<T> {
  const db = createPostgresDb({ connectionString: databaseUrl });
  try {
    return await run(db);
  } finally {
    await db.close();
  }
}

describe("startRelay", () => {
  it("creates the data directory and a migrated database", async () => {
    const dataDir = join(tempDir(), "data");
    const { databaseUrl } = await configFor(dataDir);
    const runtime = await start(dataDir, databaseUrl);
    expect(runtime.migration).toEqual({ from: 0, to: SCHEMA_VERSION });
    expect(await runtime.db.tx(async () => 42)).toBe(42);
  });

  it("starts again on its own database without migrating", async () => {
    const dataDir = tempDir();
    const { databaseUrl } = await configFor(dataDir);
    const first = await start(dataDir, databaseUrl);
    await first.close();
    const second = await start(dataDir, databaseUrl);
    expect(second.migration).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
  });

  it("refuses to start on a database newer than the code and leaves it untouched", async () => {
    const dataDir = tempDir();
    const { databaseUrl } = await configFor(dataDir);
    const first = await start(dataDir, databaseUrl);
    await first.close();
    await withDb(databaseUrl, (db) =>
      db.query("UPDATE schema_version SET version = $1", [SCHEMA_VERSION + 1]),
    );

    await expect(start(dataDir, databaseUrl)).rejects.toThrow(SchemaVersionError);
    const stored = await withDb(databaseUrl, (db) =>
      db.query("SELECT version FROM schema_version").then((result) => Number(result.rows[0]?.version)),
    );
    expect(stored).toBe(SCHEMA_VERSION + 1);
  });

  it("refuses a data directory that is not a directory", async () => {
    const file = join(tempDir(), "not-a-directory");
    writeFileSync(file, "");
    const { databaseUrl } = await configFor(tempDir());
    await expect(start(file, databaseUrl)).rejects.toThrow(/RELAY_DATA_DIR is not a writable directory/);
  });

  it("closes once", async () => {
    const dataDir = tempDir();
    const { databaseUrl } = await configFor(dataDir);
    const runtime = await start(dataDir, databaseUrl);
    await runtime.close();
    await expect(runtime.close()).resolves.toBeUndefined();
    await expect(runtime.db.tx(async () => 1)).rejects.toThrow();
  });
});

void TEST_DATABASE_URL;
