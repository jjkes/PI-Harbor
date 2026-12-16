import type { RacpApprovalRequest, RacpEventEnvelope, RacpInputRequest, RacpSessionSnapshot } from "@pi-harbor/shared";
import type { RelayControls } from "../hosts/host-link";
import { type ApprovalCard, type InputCard, type PhoneDecision, answersFor, approvalCard, inputCard } from "./approvals";

type Request = RacpApprovalRequest | RacpInputRequest;
type Choices = ReadonlyMap<string, readonly string[]>;
type Pending = { request: Request; choices: Choices };

export type ConversationPrompts = {
  readonly approvals: readonly (ApprovalCard & { decide(decision: PhoneDecision): Promise<void> })[];
  readonly inputs: readonly (InputCard & {
    readonly choices: Choices;
    edit(questionId: string, value: string): void;
    submit(): Promise<void>;
  })[];
  readonly workspace?: string;
  readonly pending: boolean;
  readonly notice: "failed" | "resolved" | "device-unavailable" | null;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === "string");
}

// The envelope's payload is unknown. Check every field used to render or authorize a card.
function valid(value: Record<string, unknown>, kind: "approval" | "input"): value is Request {
  if (!id(value.id) || !id(value.turnId) || !id(value.sessionId) || !id(value.expiresAt)) return false;
  if (kind === "approval") {
    return (value.kind === "tool" || value.kind === "plan" || value.kind === "goal") &&
      typeof value.summary === "string" && Number.isSafeInteger(value.revision) && Number(value.revision) >= 0 &&
      strings(value.allowedDecisions) && (value.allowedPermissionModes === undefined || strings(value.allowedPermissionModes)) &&
      [value.title, value.toolName, value.question].every(field => field === undefined || typeof field === "string") &&
      (value.risk === undefined || value.risk === "low" || value.risk === "medium" || value.risk === "high");
  }
  return !("kind" in value) && Array.isArray(value.questions) && value.questions.length > 0 &&
    value.questions.every(q => record(q) && id(q.id) && typeof q.question === "string" &&
      strings(q.options) && typeof q.multiSelect === "boolean") &&
    new Set(value.questions.map(q => q.id)).size === value.questions.length;
}

function deviceAuthUnavailable(error: unknown): boolean {
  return record(error) && error.code === "DEVICE_AUTH_UNAVAILABLE";
}

/** One visit owns every draft, expiry timer and in-flight prompt. No retry or background send. */
export function conversationPrompts(
  snapshot: RacpSessionSnapshot,
  grant: RelayControls | null | undefined,
  current: () => boolean,
  publish: () => void,
) {
  const sessionId = snapshot.session.id;
  const cards = new Map<string, Pending>();
  const resolved = new Set<string>();
  let active = snapshot.activeTurn?.id ?? snapshot.session.activeTurnId;
  let notice: ConversationPrompts["notice"] = null;
  let attempt: { card: Pending; controller: AbortController } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function remove(key: string) {
    const card = cards.get(key);
    if (!card) return false;
    cards.delete(key);
    if (attempt?.card === card) {
      attempt.controller.abort();
      attempt = undefined;
    }
    return true;
  }

  function schedule() {
    if (timer !== undefined) clearTimeout(timer);
    let first = Infinity;
    for (const [key, { request }] of cards) {
      const deadline = Date.parse(request.expiresAt);
      if (!(deadline > Date.now())) remove(key);
      else first = Math.min(first, deadline);
    }
    // Some Hosts represent a long-lived approval by a date beyond Android's timer range.
    if (first !== Infinity) timer = setTimeout(() => {
      if (!current()) return;
      schedule();
      publish();
    }, Math.min(first - Date.now(), 2_147_483_647));
  }

  function put(kind: "approval" | "input", payload: unknown, turnId?: string) {
    if (!record(payload) || !id(payload.id) || payload.sessionId !== sessionId ||
        (turnId !== undefined && payload.turnId !== turnId) || (active && payload.turnId !== active)) return false;
    const key = `${kind}:${payload.id}`;
    if (resolved.has(key)) return false;
    const previous = cards.get(key)?.request;
    if (!valid(payload, kind) || !(Date.parse(payload.expiresAt) > Date.now())) return remove(key);
    if (previous && "revision" in previous && "revision" in payload && payload.revision < previous.revision) return false;
    remove(key);
    cards.set(key, { request: payload, choices: new Map() });
    notice = null;
    return true;
  }

  for (const request of snapshot.pendingApprovals ?? []) put("approval", request);
  for (const request of snapshot.pendingInputs ?? []) put("input", request);
  schedule();

  function event(frame: RacpEventEnvelope): boolean {
    if (frame.sessionId !== sessionId || frame.scope !== "session") return false;
    const { payload, turnId, kind } = frame;
    switch (kind) {
      case "approval.requested":
      case "input.requested":
        if (!put(kind === "approval.requested" ? "approval" : "input", payload, turnId)) return false;
        break;
      case "approval.resolved":
      case "input.resolved": {
        if (!record(payload)) return false;
        const approval = kind === "approval.resolved";
        const requestId = approval ? payload.approvalId : payload.inputId;
        if (!id(requestId)) return false;
        const key = `${approval ? "approval" : "input"}:${requestId}`;
        const card = cards.get(key);
        if (!card || (turnId !== undefined && card.request.turnId !== turnId)) return false;
        resolved.add(key);
        remove(key);
        notice = "resolved";
        break;
      }
      case "turn.started":
      case "turn.completed":
      case "turn.interrupted":
      case "turn.canceled":
      case "turn.failed": {
        if (!id(turnId)) return false;
        const started = kind === "turn.started";
        if (started) active = turnId;
        else if (turnId === active) active = undefined;
        for (const [key, { request }] of cards) {
          if (started ? request.turnId !== turnId : request.turnId === turnId) remove(key);
        }
        break;
      }
      default:
        return false;
    }
    schedule();
    return true;
  }

  function available(key: string, card: Pending) {
    return current() && cards.get(key) === card && Date.parse(card.request.expiresAt) > Date.now();
  }

  async function run(key: string, card: Pending, action: (signal: AbortSignal) => Promise<boolean>) {
    if (attempt || !available(key, card)) return;
    const controller = new AbortController();
    attempt = { card, controller };
    notice = null;
    publish();
    try {
      const alreadyResolved = await action(controller.signal);
      if (!available(key, card)) return;
      resolved.add(key);
      remove(key);
      notice = alreadyResolved ? "resolved" : null;
    } catch (error) {
      // Neither Host errors nor verification failures may echo a private request into the screen.
      if (available(key, card)) {
        notice = deviceAuthUnavailable(error) ? "device-unavailable" : "failed";
      }
    } finally {
      if (attempt?.controller === controller) attempt = undefined;
      if (current()) {
        schedule();
        publish();
      }
    }
  }

  function view(): ConversationPrompts {
    const approvals: ConversationPrompts["approvals"][number][] = [];
    const inputs: ConversationPrompts["inputs"][number][] = [];
    for (const [key, card] of cards) {
      const { request, choices } = card;
      if ("kind" in request) {
        const respond = grant?.respondApproval;
        const approval = approvalCard(request, { isApprover: Boolean(respond) });
        approvals.push({ ...approval, async decide(decision) {
          if (respond && approval.decisions.includes(decision)) {
            await run(key, card, signal => respond(request, decision, signal));
          }
        } });
      } else {
        const respond = grant?.respondInput;
        const input = inputCard(request, { isApprover: Boolean(respond) });
        inputs.push({ ...input, choices,
          edit(questionId, value) {
            if (!respond || attempt || !available(key, card)) return;
            const question = input.questions.find(q => q.id === questionId);
            if (!question) return;
            const previous = card.choices.get(questionId) ?? [];
            let next: string[];
            if (!question.options.length) next = value ? [value] : [];
            else if (!question.options.includes(value)) return;
            else if (previous.includes(value)) next = previous.filter(v => v !== value);
            else next = question.multiSelect ? [...previous, value] : [value];
            card.choices = new Map(card.choices).set(questionId, next);
            notice = null;
            publish();
          },
          async submit() {
            if (!respond || choices !== card.choices) return;
            const answers = answersFor(input, Object.fromEntries(choices));
            await run(key, card, signal => respond(request, answers, signal));
          },
        });
      }
    }
    return { approvals, inputs, workspace: snapshot.session.workspaceLabel, pending: !!attempt, notice };
  }

  function dispose() {
    if (timer !== undefined) clearTimeout(timer);
    attempt?.controller.abort();
    cards.clear();
    resolved.clear();
  }
  return { event, view, dispose };
}
