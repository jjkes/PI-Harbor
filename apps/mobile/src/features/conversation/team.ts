import type { RacpSessionSnapshot, RacpSessionTeam, RacpSessionTeamMember } from "@pi-harbor/shared";

import type { RelayControls } from "../hosts/host-link";

/*
 * A-07's Team-mode panel (RACP `session/team` + `session/configureTeam`).
 *
 * The Host owns the roster, gates and revision; the phone may only read the
 * configuration and switch the mode on/off. A stale revision is re-read so a
 * second tap starts from the Host's current state, never from a local guess.
 */

export type TeamMemberView = {
  readonly agent: string;
  readonly enabled: boolean;
  readonly model: { readonly providerId: string; readonly modelId: string } | null;
  readonly thinkingLevel: string | null;
  readonly toolCount: number;
};

export type ConversationTeam = {
  readonly enabled: boolean;
  readonly members: readonly TeamMemberView[];
  readonly reviewGate: boolean;
  readonly qaGate: boolean;
  readonly revision: number;
  readonly loading: boolean;
  readonly pending: boolean;
  readonly failed: boolean;
  /** Loads the Host configuration on first use; a retry after a failed read. */
  load(): Promise<void>;
  /** Flips Team mode under the revision the Host last returned. */
  toggle(): Promise<void>;
};

function memberView(member: RacpSessionTeamMember): TeamMemberView {
  return {
    agent: member.agent,
    enabled: member.enabled !== false,
    model: member.model ?? null,
    thinkingLevel: member.thinkingLevel ?? null,
    toolCount: member.tools?.length ?? 0,
  };
}

function errorCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

export function conversationTeam(
  snapshot: RacpSessionSnapshot,
  grant: RelayControls | null | undefined,
  current: () => boolean,
  publish: () => void,
) {
  const sessionId = snapshot.session.id;
  const configurable = grant?.relayTeam === true &&
    typeof grant.getTeam === "function" && typeof grant.configureTeam === "function";
  let config: RacpSessionTeam | null = null;
  let loading = false;
  let pending = false;
  let failed = false;

  function apply(next: RacpSessionTeam): void {
    if (next.sessionId === sessionId) config = next;
  }

  async function load(): Promise<void> {
    if (!configurable || loading || pending || config !== null || !current()) return;
    loading = true;
    failed = false;
    publish();
    try {
      const next = await grant!.getTeam!(sessionId);
      if (!current()) return;
      apply(next);
      if (config === null) failed = true;
    } catch {
      if (current()) failed = true;
    } finally {
      loading = false;
      if (current()) publish();
    }
  }

  async function toggle(): Promise<void> {
    if (!configurable || pending || !current() || config === null) return;
    pending = true;
    failed = false;
    publish();
    try {
      const next = await grant!.configureTeam!(sessionId, {
        expectedRevision: config.revision,
        enabled: !config.enabled,
      });
      if (!current()) return;
      if (next.sessionId !== sessionId) throw new Error("Invalid team configuration");
      config = next;
    } catch (error) {
      if (!current()) return;
      failed = true;
      // A concurrent Desktop edit moved the revision; re-read before retrying.
      if (errorCode(error) === "CONFLICT") {
        try {
          const next = await grant!.getTeam!(sessionId);
          if (current()) apply(next);
        } catch {
          // The toggle failure already reports the problem.
        }
      }
    } finally {
      pending = false;
      if (current()) publish();
    }
  }

  function view(): ConversationTeam | null {
    if (!configurable) return null;
    return {
      enabled: config?.enabled === true,
      members: config ? config.members.map(memberView) : [],
      reviewGate: config?.reviewGate === true,
      qaGate: config?.qaGate === true,
      revision: config?.revision ?? 0,
      loading: loading && config === null,
      pending,
      failed,
      load,
      toggle,
    };
  }

  return { view, load };
}
