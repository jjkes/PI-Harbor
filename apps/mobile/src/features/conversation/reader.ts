import type { AgentEvent, RacpEventEnvelope, RacpPolicy, RacpSessionSnapshot, UiMessage } from "@pi-harbor/shared";

import type { HostLink, Subscription, Unsubscribe } from "../hosts/host-link";
import { type ConversationControls, conversationControls } from "./controls";
import { type ConversationModel, conversationModels } from "./models";
import { type ConversationPermission, conversationPermission } from "./permissions";
import { type ConversationPrompts, conversationPrompts } from "./prompts";
import { type ConversationTeam, conversationTeam } from "./team";
import { applyAgentEvent, seedFromItems, type Transcript } from "./transcript";

/** The registry owns the connection. Legacy viewers have no control grant. */
export type ConversationLink = Pick<HostLink, "state" | "attach" | "subscribe" | "onEvent" | "onStateChange"> &
  Partial<Pick<HostLink, "controls" | "policy">>;

export type ConversationView =
  | { readonly status: "loading" | "offline" | "failed" }
  | { readonly status: "ready"; readonly title: string; readonly transcript: Transcript;
      readonly prompts: ConversationPrompts;
      readonly controls: ConversationControls | null;
      readonly model: ConversationModel;
      readonly permission: ConversationPermission;
      readonly team: ConversationTeam | null };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function message(value: unknown): value is UiMessage {
  return record(value) && typeof value.id === "string" && typeof value.content === "string" &&
    (value.thinking == null || typeof value.thinking === "string") &&
    (value.role === "user" || value.role === "assistant" || value.role === "system" || value.role === "tool");
}

/** Only the fields read by the mobile reducer may reach a row from an unknown payload. */
function renderable(event: unknown): event is AgentEvent {
  if (!record(event)) return false;
  switch (event.type) {
    case "message_start":
    case "message_end":
    case "message_update":
    case "user_message_persisted":
      return message(event.message) && (event.deltaText == null || typeof event.deltaText === "string") &&
        (event.deltaThinking == null || typeof event.deltaThinking === "string");
    case "tool_start":
      return typeof event.toolCallId === "string" && typeof event.toolName === "string";
    case "tool_update":
    case "tool_end":
      return typeof event.toolCallId === "string";
    case "error":
      return record(event.error) && typeof event.error.code === "string" && typeof event.error.message === "string";
    default:
      return false;
  }
}

function activeToolEvent(content: unknown): AgentEvent | null {
  if (!record(content)) return null;
  if (typeof content.toolCallId !== "string" || typeof content.toolName !== "string") return null;
  return { type: "tool_start", toolCallId: content.toolCallId, toolName: content.toolName, args: content.args };
}

function initialTranscript(snapshot: RacpSessionSnapshot): Transcript {
  let transcript = seedFromItems(snapshot.items.filter((item) => message(item.content)));
  for (const item of [...snapshot.items, ...snapshot.activeItems]) {
    const content = item.content;
    if (item.status === "streaming" && message(content)) {
      transcript = applyAgentEvent(transcript, { type: "message_start", message: content });
    } else {
      const event = record(content) && "event" in content ? content.event : content;
      if (renderable(event)) transcript = applyAgentEvent(transcript, event, item);
      else if (item.status === "streaming") {
        const tool = activeToolEvent(content);
        if (tool !== null) transcript = applyAgentEvent(transcript, tool, item);
      }
    }
  }
  return transcript;
}

function release(subscription: Subscription) {
  void subscription.unsubscribe().catch(() => console.warn("Conversation subscription could not be released"));
}

/** One focused visit, including replay before events/subscribe returns. Retry starts a fresh visit. */
export function watchConversation(
  link: ConversationLink | null,
  sessionId: string,
  publish: (view: ConversationView) => void,
): Unsubscribe {
  if (!link || link.state !== "connected") {
    publish({ status: "offline" });
    return () => {};
  }

  let stopped = false;
  let subscription: Subscription | undefined;
  let offEvents: Unsubscribe | undefined;
  let disposePrompts: Unsubscribe | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const offState = link.onStateChange((state) => {
    if (state !== "connected") fail("offline");
  });

  function stop() {
    if (stopped) return;
    stopped = true;
    offState();
    offEvents?.();
    disposePrompts?.();
    if (timer !== undefined) clearTimeout(timer);
    if (subscription) release(subscription);
  }

  function fail(status: "offline" | "failed" = "failed") {
    if (stopped) return;
    stop();
    publish({ status });
  }

  async function open(host: ConversationLink) {
    const snapshot = await host.attach(sessionId);
    if (stopped) return;
    if (host.state !== "connected") return fail("offline");
    if (snapshot.session.id !== sessionId) return fail();
    let transcript = initialTranscript(snapshot);
    let sequence = snapshot.cursor.sequence;
    let acknowledged = sequence;
    let acknowledging = false;
    const seen = new Set<string>();
    const grant = host.controls;
    const current = () => !stopped && host.state === "connected" && host.controls === grant;
    const controls = grant ? conversationControls(snapshot, grant, current, flush) : null;
    const prompts = conversationPrompts(snapshot, grant, current, flush);
    const models = conversationModels(snapshot, grant, current, flush);
    const permission = conversationPermission(snapshot, grant, host.policy ?? null, current, flush);
    const team = conversationTeam(snapshot, grant, current, flush);
    disposePrompts = prompts.dispose;

    async function acknowledge() {
      if (acknowledging || !subscription || stopped) return;
      acknowledging = true;
      try {
        while (!stopped && sequence > acknowledged) {
          acknowledged = sequence;
          await subscription.ack(acknowledged);
        }
      } catch {
        fail();
      } finally {
        acknowledging = false;
      }
    }

    function flush() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (!stopped && subscription) publish({
        status: "ready", title: snapshot.session.title, transcript, controls: controls?.view() ?? null,
        prompts: prompts.view(), model: models.view(), permission: permission.view(), team: team.view(),
      });
    }

    offEvents = host.onEvent((frame: RacpEventEnvelope) => {
      if (stopped || frame.scope !== "session" || frame.sessionId !== sessionId) return;
      if (frame.kind === "resync.required" || frame.epoch !== snapshot.cursor.epoch) return fail();
      if (frame.sequence !== undefined) {
        if (frame.sequence <= sequence) return;
        sequence = frame.sequence;
        void acknowledge();
      } else {
        if (seen.has(frame.eventId) || (frame.afterSequence ?? sequence) < sequence) return;
        seen.add(frame.eventId);
        if (seen.size > 512) seen.delete(seen.values().next().value ?? "");
      }
      const promptsChanged = prompts.event(frame);
      const modelsChanged = models.event(frame);
      const permissionChanged = permission.event(frame);
      if ((controls?.event(frame) || promptsChanged || modelsChanged || permissionChanged) && subscription) flush();
      if (frame.kind !== "item.started" && frame.kind !== "item.completed" && frame.kind !== "item.delta" &&
          frame.kind !== "tool.progress" && frame.kind !== "turn.failed") return;
      if (!record(frame.payload) || !renderable(frame.payload.event)) return;
      transcript = applyAgentEvent(transcript, frame.payload.event, frame);
      if (subscription && timer === undefined) timer = setTimeout(flush, 50);
    });
    const active = await host.subscribe(sessionId, snapshot.cursor);
    if (stopped) return release(active);
    subscription = active;
    if (host.state !== "connected") return fail("offline");
    void acknowledge();
    void models.view().load();
    void team.load();
    flush();
  }

  publish({ status: "loading" });
  void open(link).catch(() => fail(link.state === "connected" ? "failed" : "offline"));
  return stop;
}
