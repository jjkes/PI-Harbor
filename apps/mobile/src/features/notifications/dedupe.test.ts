import { describe, expect, it } from "vitest";

import {
  NOTIFIED_LIMIT,
  NOTIFIED_RETENTION_MS,
  NotificationLedger,
} from "./dedupe";

/*
 * T-MC-16 (android app design §9, §6.4): “the phone keeps at most 500 notified
 * ids for 7 days, so a restart does not alert twice.” The clock is fixed so
 * the 500-entry and 7-day boundaries are exact.
 */

const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

describe("§6.4 notification ledger", () => {
  it("reports a new id once and a repeat as an update", () => {
    const ledger = new NotificationLedger();
    expect(ledger.admit("approval:host:a1", T0)).toBe("new");
    expect(ledger.admit("approval:host:a1", T0 + 1000)).toBe("update");
    expect(ledger.admit("approval:host:a1", T0 + 2000)).toBe("update");
    expect(ledger.size).toBe(1);
  });

  it("keeps the original notification time across repeats, so repeats cannot extend the window", () => {
    const ledger = new NotificationLedger();
    ledger.admit("turn:host:t1", T0);
    ledger.admit("turn:host:t1", T0 + NOTIFIED_RETENTION_MS - 1000);
    expect(ledger.list(T0 + NOTIFIED_RETENTION_MS - 1)).toEqual([{ id: "turn:host:t1", at: T0 }]);
    // Exactly 7 days after the first notification the id is forgotten.
    expect(ledger.has("turn:host:t1", T0 + NOTIFIED_RETENTION_MS)).toBe(false);
    expect(ledger.admit("turn:host:t1", T0 + NOTIFIED_RETENTION_MS)).toBe("new");
  });

  it("still remembers an id one millisecond before the 7-day boundary", () => {
    const ledger = new NotificationLedger();
    ledger.admit("input:host:i1", T0);
    expect(ledger.has("input:host:i1", T0 + NOTIFIED_RETENTION_MS - 1)).toBe(true);
    expect(ledger.admit("input:host:i1", T0 + NOTIFIED_RETENTION_MS - 1)).toBe("update");
  });

  it("holds at most 500 ids and evicts the oldest when the 501st arrives", () => {
    expect(NOTIFIED_LIMIT).toBe(500);
    const ledger = new NotificationLedger();
    for (let index = 0; index < 500; index += 1) {
      expect(ledger.admit(`turn:host:t${index}`, T0 + index)).toBe("new");
    }
    expect(ledger.size).toBe(500);
    expect(ledger.has("turn:host:t0", T0 + 1000)).toBe(true);

    // The 501st id is admitted; the oldest (t0) is the one dropped.
    expect(ledger.admit("turn:host:t500", T0 + 1000)).toBe("new");
    expect(ledger.size).toBe(500);
    expect(ledger.has("turn:host:t0", T0 + 1000)).toBe(false);
    expect(ledger.has("turn:host:t500", T0 + 1000)).toBe(true);
    // Dropping t0 means it could alert again, which is the bounded direction.
    expect(ledger.admit("turn:host:t0", T0 + 1001)).toBe("new");
  });

  it("prunes ids older than 7 days and keeps the newer ones", () => {
    const ledger = new NotificationLedger();
    ledger.admit("turn:host:old", T0);
    ledger.admit("turn:host:new", T0 + 2 * DAY);
    ledger.prune(T0 + NOTIFIED_RETENTION_MS);
    expect(ledger.list(T0 + NOTIFIED_RETENTION_MS)).toEqual([
      { id: "turn:host:new", at: T0 + 2 * DAY },
    ]);
  });

  it("does not alert again after a restart: the serialized ledger is read back", () => {
    const first = new NotificationLedger();
    first.admit("approval:host:a1", T0);
    first.admit("turn:host:t1", T0 + 1);
    const restored = NotificationLedger.parse(first.serialize());

    expect(restored.admit("approval:host:a1", T0 + 5000)).toBe("update");
    expect(restored.admit("turn:host:t1", T0 + 5000)).toBe("update");
    expect(restored.admit("approval:host:a2", T0 + 5000)).toBe("new");
  });

  it("keeps the 500 limit when a stored document was written by a larger build", () => {
    const entries = Array.from({ length: 600 }, (_, index) => ({ id: `turn:host:${index}`, at: T0 + index }));
    const ledger = NotificationLedger.parse(JSON.stringify({ v: 1, entries }));
    expect(ledger.size).toBe(500);
    expect(ledger.has("turn:host:0", T0 + 1000)).toBe(false);
    expect(ledger.has("turn:host:599", T0 + 1000)).toBe(true);
  });

  it("treats an unreadable or foreign ledger as empty instead of failing to start", () => {
    for (const raw of [null, "{not json", "{}", JSON.stringify({ v: 2, entries: [] }), JSON.stringify({ v: 1, entries: "no" })]) {
      const ledger = NotificationLedger.parse(raw);
      expect(ledger.size).toBe(0);
      expect(ledger.admit("approval:host:a1", T0)).toBe("new");
    }
  });

  it("drops malformed entries but keeps the good ones in a stored document", () => {
    const raw = JSON.stringify({
      v: 1,
      entries: [
        { id: "approval:host:a1", at: T0 },
        { id: "", at: T0 },
        { id: "turn:host:t1", at: "yesterday" },
        { id: "turn:host:t2", at: -5 },
        "garbage",
        { id: "turn:host:t3", at: T0 + 1 },
      ],
    });
    const ledger = NotificationLedger.parse(raw);
    expect(ledger.list(T0 + 10).map((entry) => entry.id).sort()).toEqual([
      "approval:host:a1",
      "turn:host:t3",
    ]);
  });

  it("forgets a single id on request without touching the others", () => {
    const ledger = new NotificationLedger();
    ledger.admit("approval:host:a1", T0);
    ledger.admit("approval:host:a2", T0);
    ledger.forget("approval:host:a1");
    expect(ledger.admit("approval:host:a1", T0 + 1)).toBe("new");
    expect(ledger.admit("approval:host:a2", T0 + 1)).toBe("update");
  });
});
