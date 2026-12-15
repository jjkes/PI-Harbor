import { RACP_ACTIVE_TURN_STATUSES, type RacpEventEnvelope, type RacpSessionSnapshot } from "@pi-harbor/shared";
import type { RelayControls, StartTurnInput } from "../hosts/host-link";

export type ConversationControls = {
  readonly busy: boolean;
  readonly running: boolean;
  readonly queued: number;
  /** Queued turn ids in Host order; each can be promoted when `canPrioritize` (§5.3). */
  readonly queuedTurnIds: readonly string[];
  readonly canPrioritize: boolean;
  readonly held: boolean;
  readonly draft: string;
  readonly pending: boolean;
  readonly failed: boolean;
  readonly canSend: boolean;
  readonly canStop: boolean;
  readonly canResume: boolean;
  edit(text: string): void;
  send(): Promise<void>;
  stop(): Promise<void>;
  resume(): Promise<void>;
  prioritize(turnId: string): Promise<void>;
};

/** Hermes provides getRandomValues via the app entry point, not randomUUID. */
function identifier(): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** One focused subscription. A displayed stop action must never follow a turn change. */
export function conversationControls(
  snapshot: RacpSessionSnapshot,
  grant: RelayControls,
  current: () => boolean,
  publish: () => void,
) {
  const { session, activeTurn } = snapshot;
  const sessionId = session.id;
  const queued = new Set(session.queuedTurnIds ?? []);
  for (const turn of snapshot.queuedTurns ?? []) {
    if (turn.sessionId === sessionId && turn.status === "queued") queued.add(turn.id);
  }
  let active = activeTurn === undefined ? session.activeTurnId :
    activeTurn.sessionId === sessionId && RACP_ACTIVE_TURN_STATUSES.includes(activeTurn.status) &&
    (!session.activeTurnId || session.activeTurnId === activeTurn.id) ? activeTurn.id : undefined;
  if (active && queued.has(active)) active = undefined;
  let running = Boolean(active) || session.status === "running" || session.status === "waiting_permission";
  let held = snapshot.queueHeld === true;
  let draft = "";
  let attempt: StartTurnInput | undefined;
  let pending = false;
  let failed = false;
  let turnVersion = 0;
  let holdVersion = 0;

  function event(frame: RacpEventEnvelope): boolean {
    if (frame.scope !== "session" || frame.sessionId !== sessionId) return false;
    const id = frame.turnId;
    switch (frame.kind) {
      case "queue.held":
      case "queue.resumed":
        holdVersion++;
        held = frame.kind === "queue.held";
        return true;
      case "turn.queued":
        if (!id || id === active) return false;
        queued.add(id);
        break;
      case "turn.started":
        if (!id) return false;
        queued.delete(id);
        active = id;
        running = true;
        break;
      case "turn.completed":
      case "turn.interrupted":
      case "turn.failed":
      case "turn.canceled":
        if (!id) return false;
        if (!queued.delete(id) && (!active || active === id)) {
          active = undefined;
          running = false;
        }
        break;
      default:
        return false;
    }
    turnVersion++;
    return true;
  }

  async function run(action: () => Promise<void>) {
    if (!current() || pending) return;
    pending = true;
    failed = false;
    publish();
    try {
      await action();
    } catch {
      // The remote error can include private content. Leave the draft for manual retry.
      failed = true;
    } finally {
      pending = false;
      if (current()) publish();
    }
  }

  function view(): ConversationControls {
    const turnId = active;
    const hold = holdVersion;
    const busy = running || queued.size > 0 || held;
    const admission = busy ? "queue" : "reject_if_busy";
    const canSend = !pending && draft.trim().length > 0 && (!busy || grant.turnQueue);
    return {
      busy, running, queued: queued.size, queuedTurnIds: [...queued], held, draft, pending, failed, canSend,
      canPrioritize: queued.size > 0 && Boolean(grant.prioritizeTurn),
      canStop: Boolean(turnId && grant.stopTurn),
      canResume: held && Boolean(grant.resumeQueue),
      edit(text) {
        if (!current() || pending || draft === text) return;
        draft = text;
        attempt = undefined;
        failed = false;
        publish();
      },
      async send() {
        if (!canSend || !draft.trim() || busy !== (running || queued.size > 0 || held)) return;
        await run(async () => {
          const version = turnVersion;
          attempt ??= { sessionId, text: draft, admission, messageId: identifier(), idempotencyKey: identifier() };
          const turn = await grant.startTurn({ ...attempt, admission });
          if (!current()) return;
          attempt = undefined;
          draft = "";
          // A live event may already have finished or replaced this turn.
          if (version !== turnVersion) return;
          if (turn.status === "queued") queued.add(turn.id);
          else if (RACP_ACTIVE_TURN_STATUSES.includes(turn.status)) {
            active = turn.id;
            running = true;
          }
        });
      },
      async stop() {
        const stop = grant.stopTurn;
        if (stop && turnId && active === turnId) await run(() => stop(sessionId, turnId));
      },
      async resume() {
        const resume = grant.resumeQueue;
        if (!resume || !held || hold !== holdVersion) return;
        await run(async () => {
          await resume(sessionId);
          if (current() && hold === holdVersion) held = false;
        });
      },
      async prioritize(turnId) {
        const promote = grant.prioritizeTurn;
        if (!promote || !queued.has(turnId)) return;
        await run(async () => {
          const turn = await promote(sessionId, turnId);
          if (!current()) return;
          queued.delete(turnId);
          if (turn.status === "queued") {
            // The Host has promoted the entry; mirror its place at the head of the local order.
            const rest = [...queued];
            queued.clear();
            queued.add(turnId);
            for (const id of rest) queued.add(id);
          } else if (RACP_ACTIVE_TURN_STATUSES.includes(turn.status)) {
            active = turn.id;
            running = true;
          }
          turnVersion++;
        });
      },
    };
  }
  return { event, view };
}
