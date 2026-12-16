import { basename } from "node:path";
import { createHash } from "node:crypto";

import type {
  PendingToolRequest,
  QueueStore,
  QueuedTurnRecord,
  SessionPort,
  SessionSummary,
} from "@pi-harbor/agent-host";
import { RacpError } from "@pi-harbor/agent-host";
import { isSessionThinkingLevel } from "@pi-harbor/shared";
import type { RacpItemSummary, RacpPermissionMode, RacpTurnOrigin, UiMessage, VoiceOrigin } from "@pi-harbor/shared";

/** Rust host-core over stdio JSON-RPC, as the ports below need it. */
export type HostRpc = {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
};

export type HostSessionRecord = {
  id: string;
  title?: string;
  projectId?: number | string;
  projectPath?: string;
  workspaceId?: string;
  workspaceName?: string;
  archived?: boolean;
  mode?: string;
  permissionMode?: string;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string;
  planningState?: string;
  createdAt?: string;
  updatedAt?: string;
  messages?: UiMessage[];
};

/** Opaque Main/Host authorization fingerprint; never send the source identity to the renderer or model. */
export function sessionWorkspaceIdentity(input: { projectId?: unknown; projectPath?: unknown }): string | null {
  const projectId = typeof input.projectId === "string"
    ? input.projectId.trim()
    : typeof input.projectId === "number" && Number.isFinite(input.projectId)
      ? String(input.projectId)
      : "";
  const projectPath = typeof input.projectPath === "string" ? input.projectPath.trim() : "";
  if (!projectId && !projectPath) return null;
  return createHash("sha256").update(JSON.stringify([projectId, projectPath])).digest("hex");
}

export function requireHostRpc(getHost: () => HostRpc | null): HostRpc {
  const host = getHost();
  if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host is not running", { retriable: true });
  return host;
}

export function toSessionSummary(record: HostSessionRecord): SessionSummary {
  const mode = record.mode === "plan" || record.mode === "goal" ? record.mode : "agent";
  const permissionMode: RacpPermissionMode =
    record.permissionMode === "accept-edits" || record.permissionMode === "auto" ? record.permissionMode : "ask";
  const planningState =
    record.planningState === "planning" || record.planningState === "awaiting_approval"
      ? record.planningState
      : "inactive";
  const projectId = record.projectId !== undefined && record.projectId !== null ? String(record.projectId).trim() : "";
  return {
    id: record.id,
    title: record.title ?? "",
    ...(projectId ? { projectId } : {}),
    workspaceIdentity: sessionWorkspaceIdentity(record),
    ...(record.projectPath ? { workspaceLabel: basename(record.projectPath) } : {}),
    ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
    ...(record.workspaceName ? { workspaceName: record.workspaceName } : {}),
    ...(record.archived === true ? { archived: true } : {}),
    mode,
    permissionMode,
    ...(typeof record.providerId === "string" && record.providerId ? { providerId: record.providerId } : {}),
    ...(typeof record.modelId === "string" && record.modelId ? { modelId: record.modelId } : {}),
    ...(isSessionThinkingLevel(record.thinkingLevel) ? { thinkingLevel: record.thinkingLevel } : {}),
    planningState,
    createdAt: record.createdAt ?? new Date(0).toISOString(),
    updatedAt: record.updatedAt ?? record.createdAt ?? new Date(0).toISOString(),
  };
}

export function toRacpItem(message: UiMessage): RacpItemSummary {
  const turnId = (message as { turnId?: string }).turnId ?? "";
  return {
    id: message.id,
    turnId,
    itemType: "message",
    status: message.status === "streaming" ? "streaming" : "completed",
    createdAt: message.createdAt,
    ...(message.parentToolCallId ? { parentToolCallId: message.parentToolCallId } : {}),
    ...(message.nestedParentToolCallId ? { nestedParentToolCallId: message.nestedParentToolCallId } : {}),
    ...(message.agentName ? { agentName: message.agentName } : {}),
    content: message,
  };
}

/** Session metadata and transcript pages straight from host `session.get`. */
export function createHostSessionPort(getHost: () => HostRpc | null): SessionPort {
  async function fetchSession(sessionId: string): Promise<HostSessionRecord | null> {
    const host = getHost();
    if (!host) return null;
    const result = await host.call<{ session?: HostSessionRecord | null }>("session.get", { id: sessionId });
    return result.session ?? null;
  }
  return {
    async get(sessionId) {
      const record = await fetchSession(sessionId);
      return record ? toSessionSummary(record) : null;
    },
    async history(sessionId, { limit, beforeItemId }) {
      const record = await fetchSession(sessionId);
      const messages = record?.messages ?? [];
      const end = beforeItemId ? messages.findIndex((message) => message.id === beforeItemId) : messages.length;
      const cut = end === -1 ? messages.length : end;
      const start = Math.max(0, cut - limit);
      const items = messages.slice(start, cut).map(toRacpItem);
      const origins = await fetchTurnOrigins(getHost(), sessionId);
      return {
        items: origins.size === 0
          ? items
          : items.map((item) => {
              const origin = origins.get(item.id);
              return origin ? { ...item, origin } : item;
            }),
        hasMore: start > 0,
      };
    },
    async findMessage(sessionId, userMessageId) {
      const result = await requireHostRpc(getHost).call<{ found?: unknown; turnId?: unknown }>(
        "session.findMessage",
        { sessionId, userMessageId },
      );
      if (!result || typeof result !== "object" || typeof result.found !== "boolean") {
        throw new RacpError("AGENT_UNAVAILABLE", "invalid host findMessage response", { retriable: true });
      }
      if (!result.found) return { found: false };
      if (result.turnId === undefined || result.turnId === null) return { found: true };
      if (typeof result.turnId !== "string" || !result.turnId) {
        throw new RacpError("AGENT_UNAVAILABLE", "invalid host findMessage response", { retriable: true });
      }
      return { found: true, turnId: result.turnId };
    },
  };
}

/** One `session.turnOrigins` row: the message, its turn and that turn's origin. */
type HostTurnOriginEntry = { messageId?: unknown; turnId?: unknown; origin?: unknown };

function parseTurnOrigin(value: unknown): RacpTurnOrigin | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { deviceId, label } = value as { deviceId?: unknown; label?: unknown };
  if (typeof deviceId !== "string" || !deviceId || typeof label !== "string") return undefined;
  return { deviceId, label };
}

/**
 * Persisted turn origins for a session's messages (detailed design §4.12).
 * Origin is display metadata: a Host that does not know the lookup (or answers
 * something unexpected) leaves history without origins instead of failing it.
 */
async function fetchTurnOrigins(host: HostRpc | null, sessionId: string): Promise<Map<string, RacpTurnOrigin>> {
  const origins = new Map<string, RacpTurnOrigin>();
  if (!host) return origins;
  let result: { entries?: HostTurnOriginEntry[] } | undefined;
  try {
    result = await host.call<{ entries?: HostTurnOriginEntry[] }>("session.turnOrigins", { sessionId });
  } catch {
    return origins;
  }
  if (!Array.isArray(result?.entries)) return origins;
  for (const entry of result.entries as HostTurnOriginEntry[]) {
    if (!entry || typeof entry !== "object") continue;
    const origin = parseTurnOrigin(entry.origin);
    if (typeof entry.messageId === "string" && entry.messageId && origin) origins.set(entry.messageId, origin);
  }
  return origins;
}

export type HostQueueEntry = {
  id: string;
  sessionId: string;
  principal: string;
  relayScope?: string;
  deliveryToken?: string;
  idempotencyKey?: string;
  inputHash: string;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: unknown;
  permissionMode: string;
  position: number;
  priority?: number;
  createdAt: string;
};

export function fromHostQueueEntry(entry: HostQueueEntry): QueuedTurnRecord {
  const permissionMode: RacpPermissionMode =
    entry.permissionMode === "accept-edits" || entry.permissionMode === "auto" ? entry.permissionMode : "ask";
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    principalSubject: entry.principal,
    ...(entry.relayScope !== undefined ? { relayScope: entry.relayScope } : {}),
    ...(entry.deliveryToken !== undefined ? { deliveryToken: entry.deliveryToken } : {}),
    content: entry.content,
    ...(entry.sessionMessageId ? { sessionMessageId: entry.sessionMessageId } : {}),
    ...(entry.userMessageId ? { userMessageId: entry.userMessageId } : {}),
    ...(entry.voiceOrigin ? { voiceOrigin: entry.voiceOrigin } : {}),
    ...(Array.isArray(entry.attachments) ? { attachments: entry.attachments as QueuedTurnRecord["attachments"] } : {}),
    effectivePermissionMode: permissionMode,
    permissionCeiling: permissionMode,
    ...(entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey } : {}),
    inputHash: entry.inputHash,
    ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
    createdAt: Date.parse(entry.createdAt) || 0,
  };
}

function queuePushParams(record: QueuedTurnRecord) {
  return {
    id: record.id,
    sessionId: record.sessionId,
    principal: record.principalSubject,
    ...(record.relayScope !== undefined ? { relayScope: record.relayScope } : {}),
    ...(record.idempotencyKey ? { idempotencyKey: record.idempotencyKey } : {}),
    inputHash: record.inputHash,
    content: record.content,
    ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
    ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
    ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
    ...(record.attachments ? { attachments: record.attachments } : {}),
    permissionMode: record.effectivePermissionMode,
  };
}

function invalidQueueResponse(): never {
  throw new RacpError("AGENT_UNAVAILABLE", "invalid host queue response", { retriable: true });
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function checkedQueueEntry(entry?: HostQueueEntry): HostQueueEntry {
  if (
    !entry || !nonempty(entry.id) || !nonempty(entry.sessionId) || !nonempty(entry.principal) ||
    (entry.relayScope !== undefined && !nonempty(entry.relayScope)) ||
    (entry.deliveryToken !== undefined && !nonempty(entry.deliveryToken)) ||
    (entry.idempotencyKey !== undefined && !nonempty(entry.idempotencyKey)) ||
    typeof entry.content !== "string" || typeof entry.inputHash !== "string" ||
    typeof entry.permissionMode !== "string" || typeof entry.createdAt !== "string" ||
    !Number.isSafeInteger(entry.position) || (entry.priority !== undefined && !Number.isSafeInteger(entry.priority))
  ) invalidQueueResponse();
  return entry;
}

function queueFlag(value: unknown): boolean {
  if (typeof value !== "boolean") invalidQueueResponse();
  return value;
}

/** The Host-owned turn queue persisted by host-core (ADR 0213). */
export function createHostQueueStore(getHost: () => HostRpc | null): QueueStore {
  return {
    async listAll() {
      const result = await requireHostRpc(getHost).call<{ entries?: HostQueueEntry[] }>("session.queueList", {});
      // An incomplete snapshot could acknowledge withdrawal while the Host still owns work.
      if (!Array.isArray(result?.entries)) invalidQueueResponse();
      const ids = new Set<string>();
      return result.entries.map((raw) => {
        const entry = checkedQueueEntry(raw);
        if (ids.has(entry.id)) invalidQueueResponse();
        ids.add(entry.id);
        return fromHostQueueEntry(entry);
      });
    },
    async push(record) {
      const params = queuePushParams(record);
      let result: { entry?: HostQueueEntry };
      try {
        result = await requireHostRpc(getHost).call("session.queuePush", params);
      } catch (error) {
        if (error && typeof error === "object" && "errorCode" in error && error.errorCode === "IDEMPOTENCY_CONFLICT") {
          throw new RacpError("IDEMPOTENCY_CONFLICT", "host rejected a reused queue key");
        }
        throw error;
      }
      const entry = checkedQueueEntry(result?.entry);
      // An idempotent RPC may return an existing row. Never mirror a different or in-flight turn as new work.
      if (
        entry.id !== params.id || entry.sessionId !== params.sessionId || entry.principal !== params.principal ||
        entry.relayScope !== params.relayScope || entry.deliveryToken !== undefined ||
        entry.idempotencyKey !== params.idempotencyKey || entry.inputHash !== params.inputHash ||
        entry.content !== params.content || entry.permissionMode !== params.permissionMode ||
        entry.sessionMessageId !== params.sessionMessageId || entry.userMessageId !== params.userMessageId
      ) {
        throw new RacpError("IDEMPOTENCY_CONFLICT", "host returned a different or claimed queued turn");
      }
    },
    async claim(sessionId, id) {
      const result = await requireHostRpc(getHost).call<{ deliveryToken?: unknown }>("session.queueClaim", { sessionId, id });
      const token = result?.deliveryToken;
      if (token !== null && !nonempty(token)) invalidQueueResponse();
      return token;
    },
    async settle(id, deliveryToken, outcome) {
      const result = await requireHostRpc(getHost).call<{ settled?: unknown }>("session.queueSettle", {
        id, deliveryToken, outcome,
      });
      return queueFlag(result?.settled);
    },
    async remove(id) {
      const result = await requireHostRpc(getHost).call<{ removed?: unknown }>("session.queueRemove", { id });
      return queueFlag(result?.removed);
    },
    async prioritize(id) {
      const result = await requireHostRpc(getHost).call<{ entry?: HostQueueEntry }>("session.queuePrioritize", { id });
      const entry = checkedQueueEntry(result?.entry);
      if (entry.id !== id || entry.priority === undefined || entry.deliveryToken !== undefined) invalidQueueResponse();
    },
    async reorder(id, direction) {
      const result = await requireHostRpc(getHost).call<{ moved?: unknown }>("session.queueReorder", { id, direction });
      return queueFlag(result?.moved);
    },
  };
}

/** Open tool requests as Host state (`permissions.pending`). */
export async function listPendingToolRequests(
  getHost: () => HostRpc | null,
  sessionId?: string,
): Promise<PendingToolRequest[]> {
  const host = getHost();
  if (!host) return [];
  const result = await host.call<{ requests?: PendingToolRequest[] }>("permissions.pending", {
    ...(sessionId ? { sessionId } : {}),
  });
  return result.requests ?? [];
}
