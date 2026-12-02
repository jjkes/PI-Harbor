import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openConnection, runInTransaction, type SqliteConnection } from "./sqlite.js";

let dir: string;
let conn: SqliteConnection;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-sqlite-"));
  conn = openConnection(join(dir, "test.sqlite"));
  conn.exec("CREATE TABLE notes (body TEXT NOT NULL)");
});

afterEach(() => {
  conn.close();
  rmSync(dir, { recursive: true, force: true });
});

function pragma(name: string): unknown {
  const row = conn.prepare(`PRAGMA ${name}`).get();
  return row === undefined ? undefined : Object.values(row)[0];
}

function insert(body: string): void {
  conn.prepare("INSERT INTO notes (body) VALUES (?)").run(body);
}

function noteCount(): number {
  return Number(conn.prepare("SELECT count(*) AS n FROM notes").get()?.n);
}

describe("openConnection", () => {
  it("applies the documented connection parameters", () => {
    expect(pragma("journal_mode")).toBe("wal");
    expect(pragma("foreign_keys")).toBe(1);
    expect(pragma("busy_timeout")).toBe(5000);
    // 1 is NORMAL.
    expect(pragma("synchronous")).toBe(1);
  });
});

describe("runInTransaction", () => {
  it("commits what the body wrote and returns its result", () => {
    const result = runInTransaction(conn, "immediate", () => {
      insert("kept");
      return "done";
    });
    expect(result).toBe("done");
    expect(noteCount()).toBe(1);
    expect(conn.isTransaction).toBe(false);
  });

  it("rolls back and rethrows when the body throws", () => {
    const failure = new Error("boom");
    expect(() =>
      runInTransaction(conn, "deferred", () => {
        insert("dropped");
        throw failure;
      }),
    ).toThrow(failure);
    expect(noteCount()).toBe(0);
    expect(conn.isTransaction).toBe(false);
  });

  it("refuses a nested transaction and leaves the outer one intact", () => {
    runInTransaction(conn, "immediate", () => {
      insert("outer");
      expect(() => runInTransaction(conn, "deferred", () => undefined)).toThrow(/already open/);
    });
    expect(noteCount()).toBe(1);
  });

  it("refuses an asynchronous body and rolls back what it wrote", () => {
    expect(() =>
      runInTransaction(conn, "immediate", async () => {
        insert("async");
      }),
    ).toThrow(TypeError);
    expect(noteCount()).toBe(0);
    expect(conn.isTransaction).toBe(false);
  });
});
