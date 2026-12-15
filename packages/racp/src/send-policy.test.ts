import type { AgentEventEnvelope, RacpEventEnvelope } from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import { RacpClient, type ClientTransport, type ClientTransportFactory } from "./client.js";
import { encodeFrame, type JsonRpcMessage } from "./jsonrpc.js";
import {
  RACP_CLOSE_CLIENT_TOO_SLOW,
  RACP_SEND_HIGH_WATER_BYTES,
  RACP_SEND_LOW_WATER_BYTES,
  SendPolicy,
  framePriority,
  utf8ByteLength,
} from "./send-policy.js";
import type { RacpConnection } from "./server.js";
import { MemoryLink, OWNER_TOKEN, flush, harness, type Harness } from "./test-harness.js";

function durableEvent(sequence: number, epoch = "ep_1"): RacpEventEnvelope {
  return {
    eventId: `evt_${sequence}`,
    scope: "session",
    sessionId: "s1",
    epoch,
    sequence,
    revision: sequence,
    kind: "turn.started",
    occurredAt: "2026-09-18T00:00:01.000Z",
    payload: {},
  };
}

function ephemeralEvent(afterSequence: number, epoch = "ep_1"): RacpEventEnvelope {
  return {
    eventId: `evt_delta_${afterSequence}`,
    scope: "session",
    sessionId: "s1",
    epoch,
    afterSequence,
    revision: afterSequence,
    kind: "item.delta",
    occurredAt: "2026-09-18T00:00:01.000Z",
    payload: {},
  };
}

function eventMessage(envelope: RacpEventEnvelope): JsonRpcMessage {
  return { jsonrpc: "2.0", method: "session/event", params: envelope };
}

describe("RACP send policy (T-HP-14)", () => {
  it("classifies events by the event-log durable split and every other frame as critical", () => {
    expect(framePriority(eventMessage(durableEvent(1)))).toBe("durable");
    expect(framePriority(eventMessage(ephemeralEvent(1)))).toBe("ephemeral");
    expect(framePriority({ jsonrpc: "2.0", id: 4, result: { ok: true } })).toBe("critical");
    expect(framePriority({ jsonrpc: "2.0", id: "srv_1", method: "approval/request", params: {} })).toBe("critical");
    expect(framePriority({ jsonrpc: "2.0", method: "events/closed", params: {} })).toBe("critical");
  });

  it("measures frames in UTF-8 bytes like Buffer.byteLength", () => {
    for (const sample of ["session/event", "café", "中文字符", "a😀b", "\ud800 orphan"]) {
      expect(utf8ByteLength(sample)).toBe(Buffer.byteLength(sample, "utf8"));
    }
  });

  it("drops and counts ephemeral events once buffered bytes plus the frame pass the high-water mark", () => {
    const backlog = { bytes: 0, drain: undefined as (() => void) | undefined };
    const policy = new SendPolicy({
      bufferedBytes: () => backlog.bytes,
      onDrain: (handler) => { backlog.drain = handler; },
    });
    const message = eventMessage(ephemeralEvent(1));
    const frame = encodeFrame(message);
    const length = utf8ByteLength(frame);
    expect(length).toBeGreaterThan(0);

    // Exactly at the high-water mark still fits.
    backlog.bytes = RACP_SEND_HIGH_WATER_BYTES - length;
    expect(policy.review(message, frame)).toEqual({ action: "send" });
    expect(policy.dropped).toBe(0);
    expect(policy.isCongested).toBe(false);

    // One more buffered byte pushes the frame over: ephemeral events are shed and counted.
    backlog.bytes += 1;
    expect(policy.review(message, frame)).toEqual({ action: "drop", droppedEphemeralEvents: 1 });
    expect(policy.review(message, frame)).toEqual({ action: "drop", droppedEphemeralEvents: 2 });
    expect(policy.dropped).toBe(2);
    expect(policy.isCongested).toBe(true);
    expect(policy.lastSafeCursor).toBeUndefined();

    // The transport's low-water drain ends the congested state; ephemeral events flow again.
    backlog.bytes = RACP_SEND_LOW_WATER_BYTES - 1;
    backlog.drain?.();
    expect(policy.isCongested).toBe(false);
    expect(policy.review(message, frame)).toEqual({ action: "send" });
    expect(policy.dropped).toBe(2);
  });

  it("closes with CLIENT_TOO_SLOW and the last safe cursor when a durable event does not fit", () => {
    const backlog = { bytes: 0 };
    const policy = new SendPolicy({ bufferedBytes: () => backlog.bytes });
    const first = eventMessage(durableEvent(7, "ep_9"));
    expect(policy.review(first, encodeFrame(first))).toEqual({ action: "send" });
    expect(policy.lastSafeCursor).toEqual({ epoch: "ep_9", sequence: 7 });

    backlog.bytes = RACP_SEND_HIGH_WATER_BYTES;
    const ephemeral = eventMessage(ephemeralEvent(7, "ep_9"));
    expect(policy.review(ephemeral, encodeFrame(ephemeral))).toEqual({ action: "drop", droppedEphemeralEvents: 1 });

    const durable = eventMessage(durableEvent(8, "ep_9"));
    const decision = policy.review(durable, encodeFrame(durable));
    expect(decision.action).toBe("close");
    if (decision.action !== "close") return;
    expect(decision.close.code).toBe(RACP_CLOSE_CLIENT_TOO_SLOW);
    expect(decision.close.reason).toBe("CLIENT_TOO_SLOW");
    expect(decision.close.error.code).toBe("CLIENT_TOO_SLOW");
    expect(decision.close.error.retriable).toBe(true);
    expect(decision.close.error.details).toEqual({ lastSafeCursor: { epoch: "ep_9", sequence: 7 } });
    expect(decision.close.lastSafeCursor).toEqual({ epoch: "ep_9", sequence: 7 });
    expect(decision.close.droppedEphemeralEvents).toBe(1);
    // The frame that could not be sent is not a safe point.
    expect(policy.lastSafeCursor).toEqual({ epoch: "ep_9", sequence: 7 });
  });

  it("closes for responses, server requests and other notifications over the high mark", () => {
    const frames: JsonRpcMessage[] = [
      { jsonrpc: "2.0", id: 4, result: { ok: true } },
      { jsonrpc: "2.0", id: "srv_1", method: "approval/request", params: { approval: {} } },
      { jsonrpc: "2.0", method: "events/closed", params: { subscriptionId: "sub_1" } },
    ];
    for (const message of frames) {
      const policy = new SendPolicy({ bufferedBytes: () => RACP_SEND_HIGH_WATER_BYTES });
      const decision = policy.review(message, encodeFrame(message));
      expect(decision.action).toBe("close");
      if (decision.action !== "close") continue;
      expect(decision.close.code).toBe(RACP_CLOSE_CLIENT_TOO_SLOW);
      expect(decision.close.reason).toBe("CLIENT_TOO_SLOW");
      expect(decision.close.error.code).toBe("CLIENT_TOO_SLOW");
      expect(decision.close.droppedEphemeralEvents).toBe(0);
      expect(decision.close.lastSafeCursor).toBeUndefined();
      expect(decision.close.error.details).toBeUndefined();
    }
  });

  it("never measures a transport without bufferedBytes (direct and SSH unchanged)", () => {
    for (const transport of [{}, { bufferedBytes: () => Number.NaN }, { bufferedBytes: () => { throw new Error("gone"); } }]) {
      const policy = new SendPolicy(transport);
      const oversized = "x".repeat(RACP_SEND_HIGH_WATER_BYTES + 1);
      expect(policy.review(eventMessage(ephemeralEvent(1)), oversized)).toEqual({ action: "send" });
      expect(policy.review(eventMessage(durableEvent(2)), oversized)).toEqual({ action: "send" });
      expect(policy.review({ jsonrpc: "2.0", id: 1, result: {} }, oversized)).toEqual({ action: "send" });
      expect(policy.dropped).toBe(0);
      expect(policy.isCongested).toBe(false);
      expect(policy.lastSafeCursor).toEqual({ epoch: "ep_1", sequence: 2 });
    }
  });
});

function envelope(sessionId: string, turnId: string, event: AgentEventEnvelope["event"]): AgentEventEnvelope {
  return { sessionId, turnId, ts: Date.parse("2026-09-18T00:00:01.000Z"), event };
}

type Backlog = { bytes: number; drain?: () => void };

type MeasuredLink = { link: MemoryLink; connection: RacpConnection; backlog: Backlog };

/** Wrap every accepted in-memory link with its own controllable backlog signal. */
function measuredLinks(h: Harness, token: string): { links: MeasuredLink[]; transport: ClientTransportFactory } {
  const links: MeasuredLink[] = [];
  const transport = async (): Promise<ClientTransport> => {
    const auth = await h.authenticator.authenticate({
      authorization: `Bearer ${token}`,
      urlHasToken: false,
      connectionId: "pending",
    });
    if (!auth) throw Object.assign(new Error("unauthorized"), { errorCode: "REMOTE_AUTH_FAILED" });
    const link = new MemoryLink();
    const base = link.serverSide();
    const backlog: Backlog = { bytes: 0 };
    const connection = h.server.accept(auth, {
      ...base,
      bufferedBytes: () => backlog.bytes,
      onDrain: (handler) => { backlog.drain = handler; },
    });
    if (!connection) throw Object.assign(new Error("refused"), { errorCode: "REMOTE_CONNECTION_FAILED" });
    links.push({ link, connection, backlog });
    return link.clientSide();
  };
  return { links, transport };
}

describe("RACP-WS slow client backlog", () => {
  it("drops ephemeral events over high, closes with CLIENT_TOO_SLOW and resumes from the last safe cursor", async () => {
    const h = await harness();
    const { links, transport } = measuredLinks(h, OWNER_TOKEN);
    const events: RacpEventEnvelope[] = [];
    let resumed: { replayComplete: boolean; starting: { sequence: number } } | undefined;
    const client = new RacpClient({
      transport,
      client: { name: "test", version: "0.15.0" },
      reconnect: { enabled: true, baseDelayMs: 1, maxAttempts: 4 },
      sleep: async () => undefined,
      onEvent: (event) => events.push(event),
      onReconnected: async (reconnected) => {
        const after = reconnected.cursorFor("s1");
        await reconnected.request("session/attach", { sessionId: "s1", ...(after ? { after } : {}) });
        resumed = await reconnected.request<{ replayComplete: boolean; starting: { sequence: number } }>("events/subscribe", {
          scope: "session",
          sessionId: "s1",
          ...(after ? { after } : {}),
        });
      },
    });
    await client.connect();
    await client.request("session/attach", { sessionId: "s1" });
    await client.request("events/subscribe", { scope: "session", sessionId: "s1" });
    h.host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    await flush();

    const first = links[0]!;
    const safe = events.filter((event) => typeof event.sequence === "number").at(-1);
    expect(safe?.kind).toBe("turn.started");
    expect(first.connection.sendPolicy.lastSafeCursor).toEqual({ epoch: safe!.epoch, sequence: safe!.sequence });

    // Over the high-water mark: ephemeral events are dropped and counted, the connection stays open.
    first.backlog.bytes = RACP_SEND_HIGH_WATER_BYTES;
    const beforeDrop = events.length;
    h.host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-18T00:00:01.000Z", status: "streaming" },
      deltaText: "shed",
    }));
    await flush();
    expect(events.length).toBe(beforeDrop);
    expect(first.connection.sendPolicy.dropped).toBe(1);
    expect(first.connection.sendPolicy.isCongested).toBe(true);
    expect(first.link.isOpen).toBe(true);

    // A durable event cannot be shed: the connection closes with the safe cursor.
    h.host.ingest(envelope("s1", "rt_1", {
      type: "message_end",
      message: { id: "m1", role: "assistant", content: "missed", createdAt: "2026-09-18T00:00:01.000Z", status: "complete" },
    }));
    await flush();
    expect(first.link.lastClose).toEqual({ code: RACP_CLOSE_CLIENT_TOO_SLOW, reason: "CLIENT_TOO_SLOW" });
    expect(first.connection.isClosed).toBe(true);
    expect(first.connection.sendPolicy.lastSafeCursor).toEqual({ epoch: safe!.epoch, sequence: safe!.sequence });

    // The client reconnects and resumes from its cursor: the missed durable event is replayed, not lost.
    for (let attempt = 0; attempt < 200 && !events.some((event) => event.kind === "item.completed"); attempt += 1) {
      await flush();
    }
    expect(links).toHaveLength(2);
    expect(resumed?.replayComplete).toBe(true);
    const resumedEvents = events.filter((event) => typeof event.sequence === "number");
    expect(resumedEvents.map((event) => event.kind)).toEqual(["turn.started", "item.completed"]);
    expect(resumedEvents[1]).toMatchObject({ epoch: safe!.epoch, sequence: safe!.sequence + 1 });
    // Ephemeral events are never replayed.
    expect(events.some((event) => event.kind === "item.delta")).toBe(false);
    await client.close();
  });

  it("leaves a transport without bufferedBytes unchanged", async () => {
    const h = await harness();
    const { client, events } = await h.connect(OWNER_TOKEN);
    await client.request("session/attach", { sessionId: "s1" });
    await client.request("events/subscribe", { scope: "session", sessionId: "s1" });
    h.host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    // Frames well over the high-water mark are still delivered: the transport cannot be measured.
    const large = "x".repeat(RACP_SEND_HIGH_WATER_BYTES);
    h.host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-18T00:00:01.000Z", status: "streaming" },
      deltaText: large,
    }));
    h.host.ingest(envelope("s1", "rt_1", {
      type: "message_end",
      message: { id: "m1", role: "assistant", content: large, createdAt: "2026-09-18T00:00:01.000Z", status: "complete" },
    }));
    await flush();
    const completed = events.find((event) => event.kind === "item.completed");
    expect(completed?.sequence).toBe(2);
    expect(events.some((event) => event.kind === "item.delta")).toBe(true);
    const connection = h.server.getConnection(client.initialized!.connectionId);
    expect(connection?.isClosed).toBe(false);
    expect(connection?.sendPolicy.dropped).toBe(0);
    expect(connection?.sendPolicy.isCongested).toBe(false);
    expect(connection?.sendPolicy.lastSafeCursor).toEqual({ epoch: completed!.epoch, sequence: 2 });
    await client.close();
  });
});
