import { describe, expect, it, vi } from "vitest";
import { VirtualClock } from "../../test/link-harness.js";
import { RecordChannel } from "./records.js";

const MAX = 65518;
const MIB = 1024 * 1024;
const WIRE = MAX + 35;

// Test double only: preserve Noise's tag length and detect a corrupt tag.
const cipher = {
  seal(plain: Uint8Array): Uint8Array {
    const result = new Uint8Array(plain.length + 16).fill(0xaa);
    result.set(plain);
    return result;
  },
  open(sealed: Uint8Array): Uint8Array {
    if (sealed.subarray(-16).some((byte) => byte !== 0xaa)) throw new Error("bad tag");
    return sealed.subarray(0, -16);
  },
};

function record(type: number, body: Uint8Array): Uint8Array {
  const plain = new Uint8Array(body.length + 1);
  plain[0] = type;
  plain.set(body, 1);
  return cipher.seal(plain);
}

function setup(overrides: Partial<ConstructorParameters<typeof RecordChannel>[0]> = {}) {
  const timers = new VirtualClock();
  const data: Uint8Array[] = [];
  const credits: number[] = [];
  const messages: string[] = [];
  const errors: string[] = [];
  const onDrain = vi.fn();
  const channel = new RecordChannel({
    timers,
    cipher,
    sendData: (sealed) => data.push(sealed) > 0,
    sendCredit: (bytes) => credits.push(bytes) > 0,
    onMessage: (text) => messages.push(text),
    onError: (code) => errors.push(code),
    onDrain,
    ...overrides,
  });
  return { channel, timers, data, credits, messages, errors, onDrain };
}

describe("T-RC-14: authenticated records", () => {
  it("splits at 65518 bytes without a redundant last fragment, even inside a code point", () => {
    const { channel, data, messages } = setup();
    const exact = "x".repeat(MAX);
    const split = `${exact.slice(1)}\u{1f310}`;
    channel.send(exact);
    channel.send(split);
    expect(data.map((bytes) => [bytes.length, cipher.open(bytes)[0]])).toEqual([
      [65535, 2],
      [65535, 1],
      [20, 2],
    ]);
    for (const frame of data) channel.receive(frame);
    expect(messages).toEqual([exact, split]);
  });

  it("rejects one byte past 1 MiB on receive and counts encoded bytes on send", () => {
    const a = setup();
    const part = record(1, new Uint8Array(MAX));
    for (let i = 0; i < 16; i++) a.channel.receive(part);
    expect(a.errors).toEqual([]);
    a.channel.receive(record(2, new Uint8Array(MIB - MAX * 16 + 1)));
    expect(a.messages).toEqual([]);
    expect(a.errors).toEqual(["E2E_RECORD_INVALID"]);
    const b = setup();
    b.channel.send("\u00e9".repeat(MIB / 2) + "x");
    expect(b.errors).toEqual(["E2E_RECORD_INVALID"]);
    expect(b.data).toEqual([]);
  });

  it.each([
    ["control", record(0x10, new TextEncoder().encode('{"type":"bye"}'))],
    ["unknown", record(3, Uint8Array.of(65))],
    ["missing type", new Uint8Array(16)],
    ["empty continuation", record(1, new Uint8Array())],
    ["oversized ciphertext", new Uint8Array(65536)],
    ["bad tag", record(2, Uint8Array.of(65)).fill(0, -1)],
    ["overlong UTF-8", record(2, Uint8Array.of(0xc0, 0xaf))],
    ["truncated UTF-8", record(2, Uint8Array.of(0xe2, 0x82))],
  ] as const)("closes once on %s and discards partial data and pending credit", (_, frame) => {
    const { channel, timers, messages, errors, credits } = setup();
    channel.receive(record(1, Uint8Array.of(65)));
    channel.receive(frame);
    channel.receive(record(2, Uint8Array.of(66)));
    expect(errors).toEqual(["E2E_RECORD_INVALID"]);
    expect(messages).toEqual([]);
    expect(credits).toEqual([]);
    expect(timers.pendingCount()).toBe(0);
  });

  it("preserves BOM and percent escapes and rejects invalid UTF-8 without TextDecoder", () => {
    vi.stubGlobal("TextDecoder", undefined);
    try {
      const { channel, messages, errors } = setup();
      const text = "\ufeff%20\u00e9";
      channel.receive(record(2, new TextEncoder().encode(text)));
      channel.receive(record(2, Uint8Array.of(0xed, 0xa0, 0x80)));
      expect(messages).toEqual([text]);
      expect(errors).toEqual(["E2E_RECORD_INVALID"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not replace isolated surrogates or retry after seal failure", () => {
    const invalid = setup();
    invalid.channel.send("\ud800");
    expect(invalid.errors).toEqual(["E2E_RECORD_INVALID"]);
    const failed = setup({ cipher: { ...cipher, seal: () => { throw new Error("exhausted"); } } });
    failed.channel.send("first");
    failed.channel.send("second");
    expect(failed.errors).toEqual(["E2E_RECORD_INVALID"]);
    expect(failed.data).toEqual([]);
  });
});

describe("T-RC-17: withdrawal controls", () => {
  const bye = { type: "bye", withdrawalId: "Az0-_", reason: "signed_out" } as const;
  const ack = { type: "bye.ack", withdrawalId: bye.withdrawalId } as const;
  const control = (text: string) => record(0x10, new TextEncoder().encode(text));

  it("exchanges authenticated controls without RACP and credits the entire wire record", () => {
    const onControl = vi.fn();
    const sender = setup({ onControl, controlOnly: true });
    const receiver = setup({
      controlOnly: true,
      onControl: (message) => {
        expect(message).toEqual(bye);
        receiver.channel.sendControl(ack);
      },
    });
    sender.channel.sendControl(bye);
    const frame = sender.data[0]!;
    expect(cipher.open(frame)[0]).toBe(0x10);
    expect(sender.channel.bufferedBytes()).toBe(frame.length + 18);
    receiver.channel.receive(frame);
    sender.channel.receive(receiver.data[0]!);
    expect(onControl).toHaveBeenCalledWith(ack);
    expect([...sender.messages, ...receiver.messages, ...sender.errors, ...receiver.errors]).toEqual([]);
    receiver.timers.advance(50);
    expect(receiver.credits).toEqual([frame.length + 18]);
    sender.channel.credit(receiver.credits[0]!);
    expect(sender.channel.bufferedBytes()).toBe(0);
  });

  it("keeps controls behind queued fragments and resumes normal messages afterward", () => {
    const onControl = vi.fn();
    const { channel, data, messages, errors } = setup({ onControl });
    const message = "x".repeat(MAX * 4);
    const next = { ...bye, reason: "sharing_disabled", withdrawalId: "-".repeat(128) } as const;
    channel.send(message);
    channel.sendControl(next);
    channel.send("tail");
    expect(data).toHaveLength(3);
    channel.credit(WIRE);
    expect(data.map((frame) => cipher.open(frame)[0])).toEqual([1, 1, 1, 2, 0x10, 2]);
    for (const frame of data) channel.receive(frame);
    expect(messages).toEqual([message, "tail"]);
    expect(onControl).toHaveBeenCalledWith(next);
    expect(errors).toEqual([]);
  });

  it.each(["send", "more", "last"])("rejects RACP immediately on control-only routes: %s", (action) => {
    const { channel, errors, messages, timers, data } = setup({ onControl: vi.fn(), controlOnly: true });
    if (action === "send") channel.send("x");
    else channel.receive(record(action === "more" ? 1 : 2, Uint8Array.of(65)));
    expect(errors).toEqual(["E2E_RECORD_INVALID"]);
    expect([...messages, ...data]).toEqual([]);
    expect(timers.pendingCount()).toBe(0);
  });

  it("rejects even valid controls without a handler or during reassembly", () => {
    const frame = control(JSON.stringify(ack));
    const unhandled = setup();
    unhandled.channel.receive(frame);
    expect(unhandled.errors).toEqual(["E2E_RECORD_INVALID"]);
    const onControl = vi.fn();
    const { channel, errors, messages, timers } = setup({ onControl });
    channel.receive(record(1, Uint8Array.of(65)));
    channel.receive(frame);
    channel.receive(record(2, Uint8Array.of(66)));
    expect(errors).toEqual(["E2E_RECORD_INVALID"]);
    expect(onControl).not.toHaveBeenCalled();
    expect(messages).toEqual([]);
    expect(timers.pendingCount()).toBe(0);
  });

  it.each([
    "{", "null", "[]", JSON.stringify({ ...ack, type: "unknown" }),
    JSON.stringify({ ...ack, reason: bye.reason }), JSON.stringify({ ...bye, extra: true }),
    JSON.stringify({ ...ack, type: "bye" }), JSON.stringify({ ...bye, reason: "unknown" }),
    ...["", "a b", "x\n", "a".repeat(129), 1].map((withdrawalId) => JSON.stringify({ ...ack, withdrawalId })),
  ])("closes on invalid control JSON: %s", (body) => {
    const onControl = vi.fn();
    const { channel, errors, messages, timers } = setup({ onControl });
    channel.receive(control(body));
    channel.receive(control(JSON.stringify(bye)));
    expect(errors).toEqual(["E2E_RECORD_INVALID"]);
    expect(onControl).not.toHaveBeenCalled();
    expect(messages).toEqual([]);
    expect(timers.pendingCount()).toBe(0);
  });

  it("rejects invalid outbound controls before writing and enforces the shared queue limit", () => {
    for (const invalid of [{ ...ack, withdrawalId: "+" }, { ...bye, extra: true }]) {
      const { channel, errors, data } = setup({ onControl: vi.fn() });
      channel.sendControl(invalid);
      channel.sendControl(bye);
      expect(errors).toEqual(["E2E_RECORD_INVALID"]);
      expect(data).toEqual([]);
    }
    const full = setup({ onControl: vi.fn() });
    for (let i = 0; i < 4; i++) full.channel.send("x".repeat(MIB - 16 * 35));
    full.channel.sendControl(ack);
    expect(full.errors).toEqual(["CLIENT_TOO_SLOW"]);
    expect(full.channel.bufferedBytes()).toBe(0);
  });
});

describe("T-RC-15: per-direction credit", () => {
  it("charges the 18-byte outer header, stops before exceeding 256 KiB and resumes in order", () => {
    const { channel, data, errors } = setup();
    channel.send("a".repeat(MAX * 4));
    channel.send("tail");
    expect(data).toHaveLength(3);
    const missing = 4 * WIRE - 256 * 1024;
    channel.credit(missing - 1);
    expect(data).toHaveLength(3);
    channel.credit(1);
    expect(data).toHaveLength(4);
    channel.credit(39);
    expect(data).toHaveLength(5);
    expect(channel.bufferedBytes()).toBe(256 * 1024);
    expect(errors).toEqual([]);
  });

  it("returns exactly 64 KiB immediately or smaller batches 50 ms after their first fragment", () => {
    const { channel, timers, credits } = setup();
    channel.receive(record(1, new Uint8Array(1)));
    timers.advance(49);
    channel.receive(record(1, new Uint8Array(2)));
    expect(credits).toEqual([]);
    timers.advance(1);
    expect(credits).toEqual([73]);
    channel.receive(record(1, new Uint8Array(1)));
    channel.receive(record(1, new Uint8Array(65536 - 36 - 35)));
    expect(credits).toEqual([73, 65536]);
    expect(timers.pendingCount()).toBe(0);
  });

  it("delivers 1 MiB over a smaller window, including synchronous credit and one low-water signal", () => {
    const receiver = setup({ sendCredit: (bytes) => { sender.channel.credit(bytes); return true; } });
    const sender = setup({ sendData: (sealed) => { receiver.channel.receive(sealed); return true; } });
    const message = "x".repeat(MIB);
    sender.channel.send(message);
    sender.channel.send("next");
    expect(receiver.messages).toEqual([message, "next"]);
    expect(sender.onDrain).toHaveBeenCalledTimes(1);
    receiver.timers.advance(50);
    expect(sender.channel.bufferedBytes()).toBe(0);
    expect([...sender.errors, ...receiver.errors]).toEqual([]);
  });

  it("rejects forged inbound data beyond locally granted credit even when outgoing credit is restored", () => {
    const full = record(2, new Uint8Array(MAX));
    let delivered = 0;
    const { channel, errors, credits } = setup({
      onMessage: () => {
        delivered++;
        // Simulate more traffic before this delivery has returned any credit.
        if (delivered <= 3) channel.receive(full);
      },
    });
    channel.send("x");
    channel.credit(36);
    channel.receive(full);
    expect(delivered).toBe(3);
    expect(errors).toEqual(["ROUTE_CREDIT_EXCEEDED"]);
    expect(credits).toEqual([]);
  });

  it.each([0, -1, 0.5, Number.NaN, 37])("rejects invalid or excess credit %s", (bytes) => {
    const { channel, errors } = setup();
    channel.send("x");
    channel.credit(bytes);
    expect(errors).toEqual(["ROUTE_CREDIT_EXCEEDED"]);
  });

  it("caps outstanding wire bytes at 4 MiB and releases queued data on failure", () => {
    const { channel, errors, data } = setup();
    for (let i = 0; i < 4; i++) channel.send("x".repeat(MIB - 16 * 35));
    expect(channel.bufferedBytes()).toBe(4 * MIB);
    channel.send("x");
    channel.credit(WIRE);
    expect(channel.bufferedBytes()).toBe(0);
    expect(errors).toEqual(["CLIENT_TOO_SLOW"]);
    expect(data).toHaveLength(3);
  });

  it("fails closed when either link write fails and disposes pending timers idempotently", () => {
    const a = setup({ sendData: () => false });
    a.channel.send("x");
    expect(a.errors).toEqual(["ROUTE_CLOSED"]);
    const b = setup({ sendCredit: () => false });
    b.channel.receive(record(2, Uint8Array.of(65)));
    b.timers.advance(50);
    expect(b.errors).toEqual(["ROUTE_CLOSED"]);
    const c = setup();
    c.channel.receive(record(1, Uint8Array.of(65)));
    c.channel.dispose();
    c.channel.dispose();
    c.channel.send("ignored");
    expect(c.timers.pendingCount()).toBe(0);
    expect(c.data).toEqual([]);
  });
});
