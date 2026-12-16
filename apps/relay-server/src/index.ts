import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import type { RelayConfig } from "./config.js";
import type { MigrationResult } from "./db/migrations.js";
import { openRelayDb, type RelayDb } from "./db/relay-db.js";
import { createRelayServer, type RelayAddress, type RelayServer } from "./http/server.js";

export interface RelayRuntime {
  readonly config: RelayConfig;
  readonly db: RelayDb;
  readonly migration: MigrationResult;
  /** Idempotent. */
  close(): Promise<void>;
}

/**
 * Bring the relay up from a validated configuration: prepare the data
 * directory (it holds the admin socket), then open and migrate the PostgreSQL
 * database. `startRelay` stays headless so tests (and any embedding host) can
 * use the database without a listener; the device link, the admin socket and
 * the sweeps are wired in here by the tasks that add them (detailed design
 * §2.13).
 */
export async function startRelay(config: RelayConfig): Promise<RelayRuntime> {
  ensureDataDir(config.dataDir);
  const { db, migration } = await openRelayDb({ databaseUrl: config.databaseUrl });
  return { config, db, migration, close: () => db.close() };
}

function ensureDataDir(dir: string): void {
  try {
    // Owner-only when created: it holds the admin socket and local secrets.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!statSync(dir).isDirectory()) throw new Error("not a directory");
    accessSync(dir, constants.R_OK | constants.W_OK);
  } catch (error) {
    throw new Error(`RELAY_DATA_DIR is not a writable directory: ${dir}`, { cause: error });
  }
}

/** A listening relay: the HTTP surface plus the runtime it was built on. */
export interface RelayHttpRuntime {
  readonly server: RelayServer;
  readonly address: RelayAddress;
  /** Closes the listener only; the caller still owns `runtime.close()`. */
  close(): Promise<void>;
}

/**
 * Put the HTTP surface of detailed design §2.4 in front of a started relay. The
 * routes are the ones this build serves; the keep-alive links, pairing
 * mailboxes, vault object store and admin socket are not part of it yet.
 */
export async function startHttp(runtime: RelayRuntime): Promise<RelayHttpRuntime> {
  const server = createRelayServer({
    config: runtime.config,
    db: runtime.db,
  });
  const address = await server.listen();
  return { server, address, close: () => server.close() };
}
