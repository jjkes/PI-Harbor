import type { RacpEventEnvelope, RacpPermissionMode, RacpPolicy, RacpSession, RacpSessionSnapshot } from "@pi-harbor/shared";

import type { RelayControls } from "../hosts/host-link";

/*
 * A-07's permission-mode selection (RACP `session/configurePermission`).
 *
 * The Host still owns the remote ceiling and rejects modes above it. The phone
 * only offers modes at or below `policy.remoteMaxPermissionMode`, never carries
 * mode/model changes, and degrades to a read-only pill when an older Host does
 * not negotiate `relayPermissionMode`.
 */

export const PERMISSION_MODE_ORDER: readonly RacpPermissionMode[] = ["ask", "accept-edits", "auto"];

const PERMISSION_MODE_RANK: Readonly<Record<RacpPermissionMode, number>> = {
  ask: 0,
  "accept-edits": 1,
  auto: 2,
};

export const PERMISSION_LABEL_KEYS: Readonly<Record<RacpPermissionMode, string>> = {
  ask: "mobile.sessions.permissionAsk",
  "accept-edits": "mobile.sessions.permissionAcceptEdits",
  auto: "mobile.sessions.permissionAuto",
};

export type ConversationPermission = {
  readonly current: RacpPermissionMode;
  readonly allowedModes: readonly RacpPermissionMode[];
  readonly ceiling: RacpPermissionMode | null;
  readonly configurable: boolean;
  readonly pending: boolean;
  readonly failed: boolean;
  select(mode: RacpPermissionMode): Promise<void>;
};

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function isPermissionMode(value: unknown): value is RacpPermissionMode {
  return value === "ask" || value === "accept-edits" || value === "auto";
}

export function permissionOf(session: Partial<RacpSession> | Record<string, unknown> | null | undefined): RacpPermissionMode | null {
  const mode = record(session)?.permissionMode;
  return isPermissionMode(mode) ? mode : null;
}

export function allowedPermissionModes(ceiling: RacpPermissionMode | null | undefined): readonly RacpPermissionMode[] {
  const cap = isPermissionMode(ceiling) ? ceiling : "ask";
  return PERMISSION_MODE_ORDER.filter((mode) => PERMISSION_MODE_RANK[mode] <= PERMISSION_MODE_RANK[cap]);
}

export function conversationPermission(
  snapshot: RacpSessionSnapshot,
  grant: RelayControls | null | undefined,
  policy: RacpPolicy | null | undefined,
  current: () => boolean,
  publish: () => void,
) {
  const sessionId = snapshot.session.id;
  const ceiling = isPermissionMode(policy?.remoteMaxPermissionMode) ? policy.remoteMaxPermissionMode : null;
  let selection: RacpPermissionMode = permissionOf(snapshot.session) ?? "ask";
  let pending = false;
  let failed = false;
  const configurable = grant?.relayPermissionMode === true &&
    typeof grant.configurePermission === "function";

  function event(frame: RacpEventEnvelope): boolean {
    if (!configurable || frame.scope !== "session" || frame.sessionId !== sessionId || frame.kind !== "session.changed") return false;
    const payload = record(frame.payload);
    const session = record(payload?.session);
    if (!session || session.id !== sessionId) return false;
    const next = permissionOf(session);
    if (!next || next === selection) return false;
    selection = next;
    return true;
  }

  async function select(mode: RacpPermissionMode): Promise<void> {
    if (!configurable || pending || !current()) return;
    if (!allowedPermissionModes(ceiling).includes(mode) || mode === selection) return;
    pending = true;
    failed = false;
    publish();
    try {
      const session = await grant!.configurePermission!(sessionId, mode);
      if (!current()) return;
      selection = permissionOf(session) ?? mode;
    } catch {
      if (current()) failed = true;
    } finally {
      pending = false;
      if (current()) publish();
    }
  }

  function view(): ConversationPermission {
    return {
      current: selection,
      allowedModes: allowedPermissionModes(ceiling),
      ceiling,
      configurable,
      pending,
      failed,
      select,
    };
  }

  return { event, view };
}
