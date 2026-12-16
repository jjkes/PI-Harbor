import { afterEach, describe, expect, it } from "vitest";
import { openEmptyTestDb, type TestPool } from "./test-support.js";

let pool: TestPool;

afterEach(async () => {
  await pool.cleanup();
});

async function setup(): Promise<TestPool> {
  pool = await openEmptyTestDb();
  await pool.db.query("CREATE TABLE notes (body TEXT NOT NULL)");
  return pool;
}

async function insert(body: string): Promise<void> {
  await pool.db.query("INSERT INTO notes (body) VALUES ($1)", [body]);
}

async function noteCount(): Promise<number> {
  const row = (await pool.db.query("SELECT count(*) AS n FROM notes")).rows[0];
  return Number(row?.n ?? 0);
}

describe("RelayDb transactions", () => {
  it("commits what the body wrote and returns its result", async () => {
    await setup();
    const result = await pool.db.tx(async (q) => {
      await q.query("INSERT INTO notes (body) VALUES ($1)", ["kept"]);
      return "done";
    });
    expect(result).toBe("done");
    expect(await noteCount()).toBe(1);
  });

  it("rolls back and rethrows when the body throws", async () => {
    await setup();
    const failure = new Error("boom");
    await expect(
      pool.db.tx(async (q) => {
        await q.query("INSERT INTO notes (body) VALUES ($1)", ["dropped"]);
        throw failure;
      }),
    ).rejects.toThrow(failure);
    expect(await noteCount()).toBe(0);
  });

  it("refuses a nested transaction and leaves the outer one intact", async () => {
    await setup();
    await pool.db.tx(async (q) => {
      await q.query("INSERT INTO notes (body) VALUES ($1)", ["outer"]);
      await expect(pool.db.tx(async () => undefined)).rejects.toThrow(/already open/);
    });
    expect(await noteCount()).toBe(1);
  });

  it("serialises concurrent transactions like the single writer it replaces", async () => {
    await setup();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = pool.db.tx(async (q) => {
      order.push("first-in");
      await q.query("INSERT INTO notes (body) VALUES ($1)", ["first"]);
      await gate;
      order.push("first-out");
    });
    const second = pool.db.tx(async (q) => {
      order.push("second-in");
      await q.query("INSERT INTO notes (body) VALUES ($1)", ["second"]);
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-in", "first-out", "second-in"]);
    expect(await noteCount()).toBe(2);
  });

  it("closes once and refuses queries afterwards", async () => {
    await setup();
    await pool.db.close();
    await expect(pool.db.close()).resolves.toBeUndefined();
    await expect(pool.db.query("SELECT 1")).rejects.toThrow();
    await expect(insert("after close")).rejects.toThrow();
  });
});
