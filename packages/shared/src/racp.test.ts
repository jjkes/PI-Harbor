import { describe, expect, it } from "vitest";
import Type from "typebox";
import * as Value from "typebox/value";

import { ErrorCodes } from "./errors.js";
import {
  LOCAL_AGENT_EVENT_TYPES,
  RACP_DEFAULT_LIMITS,
  RACP_DEFAULT_POLICY,
  RACP_EPHEMERAL_EVENT_KINDS,
  RACP_ERROR_CODES,
  RACP_EVENT_KINDS,
  RACP_HTTP_ROUTES,
  RACP_OPERATIONS,
  RACP_SCHEMAS,
  RACP_SHIPPED_BINDINGS,
  RELAY_SUBJECT_PREFIX,
  RacpClientCapabilitiesSchema,
  RacpServerCapabilitiesSchema,
  RacpEventEnvelopeSchema,
  RacpInitializeResultSchema,
  RacpSessionSnapshotSchema,
  WorkspaceFilesRequestSchema,
  RacpFindMessageParamsSchema,
  RacpFindMessageResultSchema,
  RacpItemSummarySchema,
  RacpTurnEventPayloadSchema,
  RacpTurnSchema,
  WorkspacePluginFilesRequestSchema,
  WorkspacePluginFilesResultSchema,
  allowedDecisionsAreCoherent,
  effectiveRemotePermissionMode,
  eventEnvelopeSequencingIsValid,
  formatRacpCursor,
  isCeilingExempt,
  isDurableEventKind,
  parseAccountDeviceSubject,
  parseRacpCursor,
  protocolVersionsCompatible,
  racpErrorIsRegistered,
  racpKindForAgentEvent,
  rolesAllowOperation,
  toRacpErrorCode,
  type RacpApprovalRequest,
  type RacpEventEnvelope,
  type RacpInitializeResult,
  type RacpSessionSnapshot,
} from "./racp.js";

const session = {
  id: "ses_01J",
  title: "Fix the failing test",
  projectId: "proj_1",
  mode: "agent",
  status: "idle",
  planningState: "inactive",
  permissionMode: "ask",
  queuedTurnIds: [],
  revision: 22,
  createdAt: "2026-09-10T00:00:00.000Z",
  updatedAt: "2026-09-10T00:00:00.000Z",
} as const;

const initializeResult: RacpInitializeResult = {
  protocolVersion: "1.0",
  server: { name: "pi-harbor-agent-host", version: "0.1.0" },
  connectionId: "conn_01J",
  principal: { subject: "user_123", roles: ["viewer", "controller"] },
  capabilities: {
    eventReplay: true,
    snapshot: true,
    approvals: true,
    inputRequests: true,
    attachments: true,
    serverRequests: true,
    turnQueue: true,
    hostEvents: true,
    history: true,
    remoteHostProfile: true,
    toolRelay: true,
    terminal: true,
    notifications: false,
    bindings: ["RACP-WS"],
  },
  limits: RACP_DEFAULT_LIMITS,
  policy: RACP_DEFAULT_POLICY,
};

describe("RACP schemas", () => {
  it("accepts the spec initialization result", () => {
    expect(Value.Check(RacpInitializeResultSchema, initializeResult)).toBe(true);
  });

  it.each(["relayText", "relayStop", "relayApprovals", "relayInputs"])("negotiates %s only as an optional boolean", (flag) => {
    for (const value of [undefined, true, false, 1, "true", null]) {
      const flags = value === undefined ? {} : { [flag]: value };
      const valid = value === undefined || typeof value === "boolean";
      expect(Value.Check(RacpClientCapabilitiesSchema, flags)).toBe(valid);
      expect(Value.Check(RacpServerCapabilitiesSchema, { ...initializeResult.capabilities, ...flags })).toBe(valid);
    }
  });

  it("rejects an initialization result that advertises an unknown binding", () => {
    const broken = {
      ...initializeResult,
      capabilities: { ...initializeResult.capabilities, bindings: ["RACP-FTP"] },
    };
    expect(Value.Check(RacpInitializeResultSchema, broken)).toBe(false);
  });

  it("accepts a snapshot with pending requests and queued turns", () => {
    const snapshot: RacpSessionSnapshot = {
      session: { ...session, status: "running", activeTurnId: "turn_1", queuedTurnIds: ["turn_2"] },
      activeTurn: {
        id: "turn_1",
        sessionId: session.id,
        status: "waiting_approval",
        admission: "reject_if_busy",
        effectivePermissionMode: "ask",
        startedAt: "2026-09-10T00:00:01.000Z",
      },
      queuedTurns: [
        {
          id: "turn_2",
          sessionId: session.id,
          status: "queued",
          admission: "queue",
          queuePosition: 1,
          effectivePermissionMode: "ask",
          idempotencyKey: "turn-client-7f9c",
        },
      ],
      items: [],
      activeItems: [
        {
          id: "item_1",
          turnId: "turn_1",
          itemType: "message",
          status: "streaming",
          createdAt: "2026-09-10T00:00:01.000Z",
          content: { role: "assistant", content: "partial" },
        },
      ],
      pendingApprovals: [
        {
          id: "approval_1",
          sessionId: session.id,
          turnId: "turn_1",
          kind: "tool",
          summary: "Run the selected shell command",
          expiresAt: "2026-09-10T00:30:00.000Z",
          revision: 22,
          toolName: "Bash",
          risk: "high",
          allowedDecisions: ["allow-once", "allow-session", "deny"],
        },
      ],
      pendingInputs: [],
      hasMoreHistory: true,
      cursor: { epoch: "ep_7f", sequence: 314 },
      revision: 22,
      generatedAt: "2026-09-10T00:00:02.000Z",
    };
    expect(Value.Check(RacpSessionSnapshotSchema, snapshot)).toBe(true);
    expect(Value.Check(RacpSessionSnapshotSchema, { ...snapshot, queueHeld: true })).toBe(true);
    expect(Value.Check(RacpSessionSnapshotSchema, { ...snapshot, queueHeld: "yes" })).toBe(false);
  });

  it("defines queue resume as an optional v1 controller mutation with durable state changes", () => {
    expect(RACP_OPERATIONS["queue/resume"]).toEqual({ role: "controller", profile: "v1", mutation: true });
    for (const role of ["controller", "owner", "viewer", "approver"] as const) {
      expect(rolesAllowOperation([role], "queue/resume")).toBe(role === "controller" || role === "owner");
    }
    const withCapability = (queueResume: unknown) => ({
      ...initializeResult, capabilities: { ...initializeResult.capabilities, queueResume },
    });
    expect(Value.Check(RacpInitializeResultSchema, withCapability(true))).toBe(true);
    expect(Value.Check(RacpInitializeResultSchema, withCapability(1))).toBe(false);
    expect(Value.Check(RACP_SCHEMAS.QueueResumeParams, { sessionId: "s1" })).toBe(true);
    expect(Value.Check(RACP_SCHEMAS.QueueResumeParams, { sessionId: "" })).toBe(false);
    expect(Value.Check(RACP_SCHEMAS.QueueResumeResult, { released: false, queued: 0 })).toBe(true);
    expect(Value.Check(RACP_SCHEMAS.QueueResumeResult, { released: true, queued: -1 })).toBe(false);
    expect(Value.Check(RACP_SCHEMAS.QueueResumeResult, { queued: 1 })).toBe(false);
    for (const kind of ["queue.held", "queue.resumed"] as const) {
      expect(RACP_EVENT_KINDS).toContain(kind);
      expect(Value.Check(RacpEventEnvelopeSchema.properties.kind, kind)).toBe(true);
      expect(isDurableEventKind(kind)).toBe(true);
    }
  });

  it("keeps every named schema in the generated fixture bundle", () => {
    const bundle = JSON.stringify(RACP_SCHEMAS, null, 2) + "\n";
    expect(bundle).toMatchFileSnapshot("../fixtures/racp.schema.json");
  });
});

describe("event envelopes", () => {
  const base: Omit<RacpEventEnvelope, "kind" | "sequence" | "afterSequence"> = {
    eventId: "evt_1",
    scope: "session",
    sessionId: session.id,
    turnId: "turn_1",
    epoch: "ep_7f",
    revision: 22,
    occurredAt: "2026-09-10T00:00:01.000Z",
    payload: {},
  };

  it("classifies every kind as durable or ephemeral", () => {
    for (const kind of RACP_EVENT_KINDS) {
      expect(typeof isDurableEventKind(kind)).toBe("boolean");
    }
    expect(RACP_EPHEMERAL_EVENT_KINDS).toEqual([
      "turn.activity",
      "item.delta",
      "tool.progress",
      "terminal.output",
    ]);
  });

  it("requires sequence on durable events and afterSequence on ephemeral ones", () => {
    const durable: RacpEventEnvelope = { ...base, kind: "item.completed", sequence: 315 };
    const ephemeral: RacpEventEnvelope = { ...base, kind: "item.delta", afterSequence: 315 };
    const wrong: RacpEventEnvelope = { ...base, kind: "item.delta", sequence: 316 };
    expect(Value.Check(RacpEventEnvelopeSchema, durable)).toBe(true);
    expect(eventEnvelopeSequencingIsValid(durable)).toBe(true);
    expect(eventEnvelopeSequencingIsValid(ephemeral)).toBe(true);
    expect(eventEnvelopeSequencingIsValid(wrong)).toBe(false);
  });

  it("maps every local AgentEvent type and never maps turn_end to turn.completed", () => {
    for (const type of LOCAL_AGENT_EVENT_TYPES) {
      const mapping = racpKindForAgentEvent(type);
      expect(RACP_EVENT_KINDS).toContain(mapping.kind);
      expect(mapping.durable).toBe(isDurableEventKind(mapping.kind));
    }
    expect(racpKindForAgentEvent("turn_end").kind).toBe("turn.activity");
    expect(racpKindForAgentEvent("agent_end").kind).toBe("turn.completed");
    expect(racpKindForAgentEvent("agent_end", { interrupted: true }).kind).toBe("turn.interrupted");
    expect(racpKindForAgentEvent("compaction_end")).toEqual({
      kind: "item.completed",
      durable: true,
      itemType: "compaction",
    });
    expect(racpKindForAgentEvent("message_update").durable).toBe(false);
    expect(LOCAL_AGENT_EVENT_TYPES).toContain("tool_draft");
    expect(racpKindForAgentEvent("tool_draft")).toEqual({
      kind: "item.delta", durable: false, itemType: "tool",
    });
    expect(LOCAL_AGENT_EVENT_TYPES).toContain("user_message_persisted");
    expect(racpKindForAgentEvent("user_message_persisted")).toEqual({
      kind: "item.completed", durable: true, itemType: "message",
    });
  });

  it("round-trips the SSE cursor form", () => {
    const cursor = { epoch: "ep_7f", sequence: 314 };
    expect(formatRacpCursor(cursor)).toBe("ep_7f:314");
    expect(parseRacpCursor("ep_7f:314")).toEqual(cursor);
    expect(parseRacpCursor("ep:with:colons:9")).toEqual({ epoch: "ep:with:colons", sequence: 9 });
    expect(parseRacpCursor("nocolon")).toBeNull();
    expect(parseRacpCursor("ep_7f:x")).toBeNull();
    expect(parseRacpCursor(":3")).toBeNull();
  });
});

describe("approvals", () => {
  const toolRequest: RacpApprovalRequest = {
    id: "approval_1",
    sessionId: session.id,
    turnId: "turn_1",
    kind: "tool",
    summary: "Run the selected shell command",
    expiresAt: "2026-09-10T00:30:00.000Z",
    revision: 22,
    allowedDecisions: ["allow-once", "allow-session", "deny"],
  };

  it("offers the local tool vocabulary and requires a permission mode on contracts", () => {
    expect(allowedDecisionsAreCoherent(toolRequest)).toBe(true);
    expect(
      allowedDecisionsAreCoherent({ ...toolRequest, allowedDecisions: ["approve", "reject"] }),
    ).toBe(false);
    const plan: RacpApprovalRequest = {
      ...toolRequest,
      kind: "plan",
      allowedDecisions: ["approve", "reject"],
      allowedPermissionModes: ["ask", "accept-edits", "auto"],
    };
    expect(allowedDecisionsAreCoherent(plan)).toBe(true);
    expect(allowedDecisionsAreCoherent({ ...plan, allowedPermissionModes: undefined })).toBe(false);
    expect(allowedDecisionsAreCoherent({ ...plan, allowedDecisions: ["allow-once"] })).toBe(false);
  });

  it("validates schemas for every request shape", () => {
    expect(Value.Check(RACP_SCHEMAS.ApprovalRequest, toolRequest)).toBe(true);
    expect(
      Value.Check(RACP_SCHEMAS.InputResponse, {
        inputId: "input_1",
        answers: [["a"], null],
        context: { requestId: "req_1", idempotencyKey: "k1", expectedRevision: 22 },
      }),
    ).toBe(true);
  });
});

describe("account device subjects", () => {
  it("preserves both identifiers without rewriting the subject", () => {
    expect(RELAY_SUBJECT_PREFIX).toBe("relay:");
    expect(parseAccountDeviceSubject("relay:Acct_42:dev-9")).toEqual({ accountId: "Acct_42", deviceId: "dev-9" });
  });

  it("rejects unrelated, incomplete and ambiguous subjects", () => {
    for (const subject of ["dev_owner", "pairing:a:b", "Relay:a:b", "relay:", "relay:a", "relay::b", "relay:a:",
      "relay:a:b:", "relay:a:b:c", "relay: a:b", "relay:a:b\n"]) {
      expect(parseAccountDeviceSubject(subject), subject).toBeNull();
    }
  });
});

describe("remote permission ceiling", () => {
  const policy = { remoteMaxPermissionMode: "ask", applyCeilingToPairedDevices: false } as const;

  it.each([
    [false, false, false, false],
    [false, true, false, false],
    [true, false, false, true],
    [true, true, false, false],
    [false, false, true, true],
    [true, true, true, true],
  ])("keeps turn and persistent exemptions aligned (paired=%s, enforced=%s, override=%s)",
    (pairedDevice, applyCeilingToPairedDevices, approverOverride, exempt) => {
      const input = { pairedDevice, approverOverride, policy: { ...policy, applyCeilingToPairedDevices } };
      expect(isCeilingExempt(input)).toBe(exempt);
      expect(effectiveRemotePermissionMode({ ...input, sessionMode: "auto" })).toBe(exempt ? "auto" : "ask");
    });

  it("caps gateway-routed principals at the ceiling", () => {
    expect(
      effectiveRemotePermissionMode({
        sessionMode: "auto",
        policy,
        pairedDevice: false,
        approverOverride: false,
      }),
    ).toBe("ask");
    expect(
      effectiveRemotePermissionMode({
        sessionMode: "accept-edits",
        policy: { ...policy, remoteMaxPermissionMode: "auto" },
        pairedDevice: false,
        approverOverride: false,
      }),
    ).toBe("accept-edits");
  });

  it("exempts paired devices unless the host policy re-applies the ceiling", () => {
    expect(
      effectiveRemotePermissionMode({
        sessionMode: "auto",
        policy,
        pairedDevice: true,
        approverOverride: false,
      }),
    ).toBe("auto");
    expect(
      effectiveRemotePermissionMode({
        sessionMode: "auto",
        policy: { ...policy, applyCeilingToPairedDevices: true },
        pairedDevice: true,
        approverOverride: false,
      }),
    ).toBe("ask");
    expect(
      effectiveRemotePermissionMode({
        sessionMode: "auto",
        policy: { ...policy, applyCeilingToPairedDevices: true },
        pairedDevice: true,
        approverOverride: true,
      }),
    ).toBe("auto");
  });
});

describe("catalog and roles", () => {
  it("lets owners do everything and keeps approver and controller separate", () => {
    expect(rolesAllowOperation(["owner"], "session/archive")).toBe(true);
    expect(rolesAllowOperation(["controller"], "session/archive")).toBe(true);
    expect(rolesAllowOperation(["viewer"], "session/archive")).toBe(false);
    expect(rolesAllowOperation(["viewer"], "turn/start")).toBe(false);
    expect(rolesAllowOperation(["controller"], "turn/start")).toBe(true);
    expect(rolesAllowOperation(["controller"], "approval/respond")).toBe(false);
    expect(rolesAllowOperation(["approver"], "approval/respond")).toBe(true);
    expect(rolesAllowOperation(["approver"], "turn/start")).toBe(false);
    expect(rolesAllowOperation(["approver"], "session/get")).toBe(true);
    expect(rolesAllowOperation([], "connection/initialize")).toBe(true);
    expect(rolesAllowOperation([], "session/get")).toBe(false);
  });

  it("maps every HTTP route to a catalog operation", () => {
    for (const operation of Object.keys(RACP_HTTP_ROUTES)) {
      expect(RACP_OPERATIONS).toHaveProperty(operation);
    }
    expect(RACP_SHIPPED_BINDINGS).toEqual(["RACP-WS"]);
  });

  it("marks every operation with a profile", () => {
    for (const spec of Object.values(RACP_OPERATIONS)) {
      expect(["v1", "remote-host"]).toContain(spec.profile);
    }
  });
});

describe("versions and errors", () => {
  it("accepts minor additions and rejects a different major", () => {
    expect(protocolVersionsCompatible("1.0", "1.0")).toBe(true);
    expect(protocolVersionsCompatible("1.0", "1.3")).toBe(true);
    expect(protocolVersionsCompatible("1.0", "2.0")).toBe(false);
    expect(protocolVersionsCompatible("1.0", "banana")).toBe(false);
  });

  it("registers every RACP code in the shared AppError vocabulary", () => {
    for (const code of Object.keys(RACP_ERROR_CODES) as Array<keyof typeof RACP_ERROR_CODES>) {
      expect(racpErrorIsRegistered(code), code).toBe(true);
      expect(Object.values(ErrorCodes)).toContain(code);
    }
  });

  it("maps local timeout outcomes to APPROVAL_EXPIRED", () => {
    expect(toRacpErrorCode("PERMISSION_TIMEOUT")).toBe("APPROVAL_EXPIRED");
    expect(toRacpErrorCode("PLAN_APPROVAL_TIMEOUT")).toBe("APPROVAL_EXPIRED");
    expect(toRacpErrorCode("TOOL_DENIED")).toBe("TOOL_DENIED");
  });

  it("keeps the spec default limits and policy", () => {
    expect(RACP_DEFAULT_LIMITS.maxFrameBytes).toBe(1048576);
    expect(RACP_DEFAULT_LIMITS.maxPromptBytes).toBe(262144);
    expect(RACP_DEFAULT_LIMITS.maxAttachmentBytes).toBe(52428800);
    expect(RACP_DEFAULT_LIMITS.replayWindowEvents).toBe(10000);
    expect(RACP_DEFAULT_LIMITS.maxQueuedTurnsPerSession).toBe(8);
    expect(RACP_DEFAULT_POLICY).toEqual({
      remoteMaxPermissionMode: "ask",
      applyCeilingToPairedDevices: false,
      approvalLifetimeMs: 1800000,
    });
  });
});

describe("SSH repository instruction file contract", () => {
  it("accepts the additive operation and preserves existing file operations", () => {
    for (const operation of ["instructions", "list", "read", "index", "resolve", "image", "diff"]) {
      expect(Value.Check(WorkspaceFilesRequestSchema, { path: "/repo", operation })).toBe(true);
    }
    expect(Value.Check(WorkspaceFilesRequestSchema, { path: "/repo", operation: "instructions", globalHome: true })).toBe(false);
    expect(Value.Check(WorkspaceFilesRequestSchema, { path: "/repo", operation: "unknown" })).toBe(false);
  });
});

it("declares plugin file browsing as an owner-only read without changing workspace tools", () => {
  expect(RACP_OPERATIONS["workspace/pluginFiles"]).toEqual({ role: "owner", profile: "remote-host", mutation: false });
  expect(RACP_OPERATIONS["workspace/files"]).toEqual({ role: "owner", profile: "remote-host", mutation: false });
});

it("keeps the plugin file contract closed and requires real preview metadata", () => {
  const input = { path: "/repo", ref: "docs/a.md", operation: "preview", scope: ["docs/**"] };
  expect(Value.Check(WorkspacePluginFilesRequestSchema, input)).toBe(true);
  for (const invalid of [{ ...input, operation: "write" }, { ...input, scope: undefined }, { ...input, hostKey: "other" }]) {
    expect(Value.Check(WorkspacePluginFilesRequestSchema, invalid)).toBe(false);
  }
  expect(Value.Check(WorkspacePluginFilesResultSchema, { kind: "text", content: "ok", size: 2, mtimeMs: 123 })).toBe(true);
  expect(Value.Check(WorkspacePluginFilesResultSchema, { kind: "text", size: 2, mtimeMs: 123 })).toBe(false);
  expect(Value.Check(WorkspacePluginFilesResultSchema, { kind: "image", dataUrl: "https://untrusted/image", size: 2, mtimeMs: 123 })).toBe(false);
});

describe("turn event origin and reason contract (T-HP-16)", () => {
  const origin = { deviceId: "k3m9x2pq7tvd", label: "Pixel 8" };
  const baseTurn = {
    id: "turn_1",
    sessionId: "ses_01J",
    status: "completed" as const,
    admission: "reject_if_busy" as const,
    effectivePermissionMode: "ask" as const,
  };
  const turnEnvelope = (payload: unknown): RacpEventEnvelope => ({
    eventId: "evt_1",
    scope: "session",
    sessionId: "ses_01J",
    turnId: "turn_1",
    epoch: "ep_7f",
    sequence: 3,
    revision: 3,
    kind: "turn.completed",
    occurredAt: "2026-12-01T00:00:01.000Z",
    payload,
  });

  it("accepts turn event payloads with and without origin and reason", () => {
    const bare = { turn: baseTurn, event: { type: "agent_end" } };
    const remote = { turn: { ...baseTurn, origin }, origin };
    const canceled = { turn: { ...baseTurn, status: "canceled" }, reason: "device_removed", origin };
    for (const payload of [bare, remote, canceled]) {
      expect(Value.Check(RacpTurnEventPayloadSchema, payload)).toBe(true);
    }
    expect(Value.Check(RacpTurnEventPayloadSchema, { origin: { deviceId: "", label: "x" } })).toBe(false);
    expect(Value.Check(RacpTurnEventPayloadSchema, { origin: { deviceId: "x" } })).toBe(false);
    expect(Value.Check(RacpTurnEventPayloadSchema, { reason: "user_clicked" })).toBe(false);
    for (const reason of ["consent_withdrawn", "device_removed", "host_sharing_disabled"] as const) {
      expect(Value.Check(RacpTurnEventPayloadSchema, { reason })).toBe(true);
    }
  });

  it("keeps envelopes, turns, and items readable across old and new schemas", () => {
    // The wire envelope stays open: a peer that has never heard of `origin`
    // or `reason` still reads an event carrying them.
    expect(Value.Check(RacpEventEnvelopeSchema, turnEnvelope({ turn: { ...baseTurn, origin }, origin }))).toBe(true);
    expect(Value.Check(RacpEventEnvelopeSchema, turnEnvelope({ turn: baseTurn }))).toBe(true);
    // Old v1 turn/item shapes (no origin field at all) and the new ones read each other.
    const legacyTurn = Type.Object({
      id: Type.String({ minLength: 1 }), sessionId: Type.String({ minLength: 1 }),
      status: Type.String(), admission: Type.String(), effectivePermissionMode: Type.String(),
    });
    const legacyItem = Type.Object({
      id: Type.String({ minLength: 1 }), turnId: Type.String({ minLength: 1 }),
      itemType: Type.String(), status: Type.String(), createdAt: Type.String(),
    });
    expect(Value.Check(legacyTurn, { ...baseTurn, origin })).toBe(true);
    expect(Value.Check(RacpTurnSchema, baseTurn)).toBe(true);
    expect(Value.Check(RacpTurnSchema, { ...baseTurn, origin })).toBe(true);
    expect(Value.Check(RacpTurnSchema, { ...baseTurn, origin: { deviceId: "x" } })).toBe(false);
    const item = {
      id: "m1", turnId: "turn_1", itemType: "message", status: "completed",
      createdAt: "2026-12-01T00:00:01.000Z", content: { id: "m1" },
    };
    expect(Value.Check(legacyItem, { ...item, origin })).toBe(true);
    expect(Value.Check(RacpItemSummarySchema, item)).toBe(true);
    expect(Value.Check(RacpItemSummarySchema, { ...item, origin })).toBe(true);
    expect(Value.Check(RacpItemSummarySchema, { ...item, origin: { label: "missing id" } })).toBe(false);
  });
});

it("declares session/findMessage as a read-only v1 viewer lookup (HP-13)", () => {
  expect(RACP_OPERATIONS["session/findMessage"]).toEqual({ role: "viewer", profile: "v1", mutation: false });
  for (const role of ["viewer", "controller", "approver", "owner"] as const) {
    expect(rolesAllowOperation([role], "session/findMessage")).toBe(true);
  }
  expect(rolesAllowOperation([], "session/findMessage")).toBe(false);
  const params = { sessionId: "ses_01J", userMessageId: "6f1c1e2a-3b4d-4c5e-8f6a-7b8c9d0e1f2a" };
  expect(Value.Check(RacpFindMessageParamsSchema, params)).toBe(true);
  expect(Value.Check(RacpFindMessageParamsSchema, { ...params, userMessageId: "" })).toBe(false);
  expect(Value.Check(RacpFindMessageParamsSchema, { ...params, extra: true })).toBe(false);
  expect(Value.Check(RacpFindMessageParamsSchema, { sessionId: "ses_01J" })).toBe(false);
  expect(Value.Check(RacpFindMessageResultSchema, { found: false })).toBe(true);
  expect(Value.Check(RacpFindMessageResultSchema, { found: true, turnId: "turn_1" })).toBe(true);
  expect(Value.Check(RacpFindMessageResultSchema, { found: true, turnId: "" })).toBe(false);
  expect(Value.Check(RacpFindMessageResultSchema, { turnId: "turn_1" })).toBe(false);
});
