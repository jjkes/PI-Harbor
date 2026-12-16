import type { ClientTransport } from "@pi-harbor/racp/client";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { createTranslator } from "../app/i18n";
import { themeFor } from "../app/theme";
import { relayHostLinkFactory } from "../features/hosts/relay-link";
import { ConversationScreen } from "./ConversationScreen";

// The Node renderer has no native navigation or stateful mounts.
// Keep the real screen, UI components, reader, link and RACP framing in this path.
const phone = vi.hoisted(() => ({
  states: [] as unknown[],
  index: 0,
  focus: () => () => {},
  buttons: new Map<string, () => Promise<void> | void>(),
  fields: new Map<string, (text: string) => void>(),
  pan: null as null | {
    onMoveShouldSetPanResponder?: (event: unknown, gesture: { dx: number; dy: number }) => boolean;
    onPanResponderRelease?: (event: unknown, gesture: { dx: number; dy: number }) => void;
  },
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState(initial: unknown) {
    const slot = phone.index++;
    if (!(slot in phone.states)) phone.states[slot] = initial;
    return [phone.states[slot], (value: unknown) => {
      phone.states[slot] = typeof value === "function" ? value(phone.states[slot]) : value;
    }];
  },
}));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect(effect: typeof phone.focus) { phone.focus = effect; },
}));
vi.mock("react-native-svg", () => ({
  Svg: () => null, Path: "path", Circle: "circle", Rect: "rect", Line: "line", Polyline: "polyline", Polygon: "polygon",
}));
vi.mock("react-native", () => ({
  NativeModules: {},
  PanResponder: { create: (config: typeof phone.pan) => { phone.pan = config; return { panHandlers: {} }; } },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
  View: ({ children }: { children: ReactNode }) => children,
  ScrollView: ({ children }: { children: ReactNode }) => children,
  Modal: ({ children }: { children: ReactNode }) => children,
  Image: () => null,
  ActivityIndicator: () => null,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn(async () => {}) },
  FlatList: ({ ListHeaderComponent, data, renderItem }: {
    ListHeaderComponent: ReactNode; data: { id: string }[]; renderItem: (row: { item: unknown }) => ReactNode;
  }) => <>{ListHeaderComponent}{data.map(item => <div key={item.id}>{renderItem({ item })}</div>)}</>,
  Pressable(props: { accessibilityLabel?: string; disabled?: boolean; onPress?: () => Promise<void> | void; children: ReactNode }) {
    if (!props.disabled && props.accessibilityLabel && props.onPress) phone.buttons.set(props.accessibilityLabel, props.onPress);
    return props.children;
  },
  TextInput(props: { accessibilityLabel: string; editable: boolean; onChangeText: (text: string) => void }) {
    if (props.editable) phone.fields.set(props.accessibilityLabel, props.onChangeText);
    return null;
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

const t = createTranslator("en");
const approval = {
  id: "a", kind: "tool", sessionId: "s", turnId: "turn", toolName: "Bash", summary: "Run pnpm test in /project",
  expiresAt: "2099-01-01T00:00:00.000Z", allowedDecisions: ["allow-once", "allow-session", "deny"], revision: 1,
};
const input = {
  id: "i", sessionId: "s", turnId: "turn", expiresAt: approval.expiresAt,
  questions: [
    { id: "x", question: "Pick", options: ["Blue", "Red"], multiSelect: true },
    { id: "y", question: "Skip this", options: ["One", "Two"], multiSelect: false },
    { id: "z", question: "Comment", options: [], multiSelect: false },
  ],
};
const full = { relayText: true, relayApprovals: true, relayInputs: true };
const roles = ["controller", "approver"];
let leave: (() => void) | undefined;
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  leave?.();
  await close?.();
  phone.states.length = 0;
  phone.pan = null;
  vi.useRealTimers();
});

async function open(
  capabilities: object = full,
  granted = roles,
  options: { session?: Record<string, unknown>; replies?: Record<string, unknown>; items?: unknown[] } = {},
) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const replies: Record<string, unknown> = {
    "connection/initialize": { server: { hostId: "host" }, capabilities, principal: { roles: granted } },
    "session/attach": { snapshot: { session: { id: "s", title: "Session", activeTurnId: "turn", ...(options.session ?? {}) },
      items: options.items ?? [], activeItems: [], pendingApprovals: [approval], pendingInputs: [input], cursor: { epoch: "e", sequence: 0 } } },
    "events/subscribe": { subscriptionId: "sub", replayComplete: true },
    "approval/respond": { approvalId: "a", status: "resolved", alreadyResolved: false },
    "input/respond": { inputId: "i", status: "resolved" },
    ...(options.replies ?? {}),
  };
  let receive: (frame: string) => void;
  let disconnect: () => void;
  let sequence = 0;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const transport: ClientTransport = {
    onMessage(handler) { receive = handler; },
    onClose(handler) { disconnect = () => handler({ code: 1006, reason: "offline" }); },
    onError: vi.fn(), close: vi.fn(),
    send(frame) {
      const { id, method, params } = JSON.parse(frame);
      if (id === undefined) return;
      calls.push({ method, params });
      receive(JSON.stringify({ jsonrpc: "2.0", id, result: replies[method] ?? {} }));
    },
  };
  const create = relayHostLinkFactory({ transportFactory: () => async () => transport });
  const link = create({ deviceId: "pc", hostId: "host", label: "Desk", online: true });
  if (!link) throw new Error("Missing link");
  close = link.close;
  await link.connect();
  const render = () => {
    phone.buttons.clear();
    phone.fields.clear();
    phone.index = 0;
    return renderToStaticMarkup(<ConversationScreen t={t} theme={themeFor("light")} link={link} sessionId="s"
      hostLabel="Desk" onRefresh={async () => {}} onBack={() => {}} />);
  };
  render();
  leave = phone.focus();
  await vi.advanceTimersByTimeAsync(0);
  render();
  return {
    render, calls, replies,
    drop: () => disconnect(),
    responses: () => calls.filter(call => call.method.endsWith("/respond")),
    emit(kind: string, payload: unknown, turnId = "turn") {
      receive(JSON.stringify({ jsonrpc: "2.0", method: "session/event", params: {
        scope: "session", sessionId: "s", turnId, sequence: ++sequence, eventId: String(sequence), epoch: "e", kind, payload,
      } }));
      return render();
    },
  };
}

function button(label: string): () => Promise<void> | void {
  const press = phone.buttons.get(label);
  if (!press) throw new Error(`Missing button: ${label}`);
  return press;
}

function buttonStarting(prefix: string): () => Promise<void> | void {
  const label = [...phone.buttons.keys()].find((key) => key.startsWith(prefix));
  if (!label) throw new Error(`Missing button starting with: ${prefix}`);
  return button(label);
}

it.each([
  [{}, roles], [full, ["viewer"]], [full, ["controller"]], [full, ["approver"]],
  [{ ...full, relayText: false }, roles], [{ ...full, relayApprovals: "true", relayInputs: 1 }, roles],
] as const)("shows pending requests but keeps an unnegotiated route read-only (%j, %j)", async (caps, principal) => {
  const f = await open(caps, [...principal]);
  const body = f.render();
  expect(body).toContain(approval.summary);
  expect(body).toContain("Pick");
  expect(body).toContain("Desk");
  expect(body).toContain("Respond on the Host.");
  expect(body).not.toContain("Allow once");
  expect(body).not.toContain("Submit answers");
  expect(phone.fields.has("Comment")).toBe(false);
  expect(f.responses()).toEqual([]);
});

it("negotiates the new bits and sends only the exact chosen decision once, without an OS credential gate", async () => {
  const f = await open({ ...full, relayInputs: false });
  expect(f.calls[0]?.params.capabilities).toMatchObject({ relayApprovals: true, relayInputs: true });
  expect(phone.buttons.has("Submit answers")).toBe(false);
  expect(phone.buttons.has("Allow once")).toBe(true);
  expect(phone.buttons.has("Allow for this chat")).toBe(true);
  expect(phone.buttons.has("Deny")).toBe(true);
  const press = button("Allow once");
  await press();
  expect(f.responses()).toEqual([{ method: "approval/respond", params: {
    sessionId: "s", turnId: "turn", approvalId: "a", decision: "allow-once", context: { requestId: expect.stringMatching(/\S/) },
  } }]);
  expect(f.render()).not.toContain(approval.summary);
  await press();
  expect(f.responses()).toHaveLength(1);
});

it("sends the session-wide decision exactly as the Host offers it", async () => {
  const f = await open();
  await button("Allow for this chat")();
  expect(f.responses()).toEqual([{ method: "approval/respond", params: {
    sessionId: "s", turnId: "turn", approvalId: "a", decision: "allow-session", context: { requestId: expect.stringMatching(/\S/) },
  } }]);
});

it("keeps the card and shows a generic failure when the Host rejects the response", async () => {
  const f = await open(full, roles, { replies: { "approval/respond": {} } });
  await button("Deny")();
  expect(f.responses()).toHaveLength(1);
  const body = f.render();
  expect(body).toContain(t("chat.relayDecisionFailed"));
  expect(body).toContain(approval.summary);
  expect(body).not.toContain(t("chat.relayOnHost"));
});

it("selects several choices, skips a question and submits free text by position", async () => {
  const f = await open({ ...full, relayApprovals: false });
  expect(phone.buttons.has("Deny")).toBe(false);
  for (const value of ["Blue", "Red"]) {
    await button(value)();
    f.render();
  }
  phone.fields.get("Comment")?.("details");
  f.render();
  await button("Submit answers")();
  expect(f.responses()).toEqual([{ method: "input/respond", params: {
    sessionId: "s", turnId: "turn", inputId: "i", answers: [["Blue", "Red"], null, ["details"]],
    context: { requestId: expect.stringMatching(/\S/) },
  } }]);
  expect(f.render()).not.toContain("Pick");
});

it.each(["plan", "goal"] as const)("offers Desktop's approve modes and reject for a %s approval", async kind => {
  const f = await open(full, roles, { replies: {
    "connection/initialize": { server: { hostId: "host" }, capabilities: full, principal: { roles },
      policy: { remoteMaxPermissionMode: "auto", applyCeilingToPairedDevices: false, approvalLifetimeMs: 120_000 } },
  } });
  const body = f.emit("approval.requested", { ...approval, revision: 2, kind,
    allowedDecisions: ["approve", "reject"], allowedPermissionModes: ["accept-edits", "auto", "ask"] });
  expect(body).toContain(t(`${kind}.approveAuto`));
  expect(phone.buttons.has(t(`${kind}.approveAsk`))).toBe(true);
  expect(phone.buttons.has(t(`${kind}.approveAcceptEdits`))).toBe(true);
  expect(phone.buttons.has(t(`${kind}.approveAuto`))).toBe(true);
  expect(phone.buttons.has(t(`${kind}.reject`))).toBe(true);
  expect(phone.buttons.has("Allow once")).toBe(false);
  await button(t(`${kind}.approveAcceptEdits`))();
  expect(f.responses()[0]?.params).toEqual({ sessionId: "s", turnId: "turn", approvalId: "a", decision: "approve",
    permissionMode: "accept-edits", context: { requestId: expect.any(String) } });
});

it("disables offered contract modes above the Host ceiling but keeps rejection available", async () => {
  const f = await open(full, roles, { replies: {
    "connection/initialize": { server: { hostId: "host" }, capabilities: full, principal: { roles },
      policy: { remoteMaxPermissionMode: "ask", applyCeilingToPairedDevices: false, approvalLifetimeMs: 120_000 } },
  } });
  const body = f.emit("approval.requested", { ...approval, revision: 2, kind: "goal",
    allowedDecisions: ["approve", "reject"], allowedPermissionModes: ["ask", "accept-edits", "auto"] });
  expect(body).toContain(t("goal.approveAuto"));
  expect(phone.buttons.has(t("goal.approveAsk"))).toBe(true);
  expect(phone.buttons.has(t("goal.approveAcceptEdits"))).toBe(false);
  expect(phone.buttons.has(t("goal.approveAuto"))).toBe(false);
  await button(t("goal.reject"))();
  expect(f.responses()).toEqual([{ method: "approval/respond", params: {
    sessionId: "s", turnId: "turn", approvalId: "a", decision: "reject", context: { requestId: expect.any(String) },
  } }]);
});

it("offers only the approve modes the Host lists", async () => {
  const f = await open();
  f.emit("approval.requested", { ...approval, revision: 2, kind: "plan",
    allowedDecisions: ["approve", "reject"], allowedPermissionModes: ["ask"] });
  expect(phone.buttons.has(t("plan.approveAsk"))).toBe(true);
  expect(phone.buttons.has(t("plan.approveAcceptEdits"))).toBe(false);
  expect(phone.buttons.has(t("plan.approveAuto"))).toBe(false);
  expect(phone.buttons.has(t("plan.reject"))).toBe(true);
  await button(t("plan.approveAsk"))();
  expect(f.responses()[0]?.params).toMatchObject({ decision: "approve", permissionMode: "ask" });
});

it.each(["leave", "reconnect", "resolved", "updated", "expired", "ended"])("does not send a decision after %s", async reason => {
  const f = await open();
  f.emit("approval.requested", { ...approval, revision: 2, expiresAt: "2026-01-01T00:00:05Z" });
  const press = button("Deny");
  if (reason === "leave") leave?.();
  if (reason === "reconnect") { f.drop(); await vi.advanceTimersByTimeAsync(501); }
  if (reason === "resolved") expect(f.emit("approval.resolved", { approvalId: "a" })).not.toContain(approval.summary);
  if (reason === "updated") f.emit("approval.requested", { ...approval, revision: 3, allowedDecisions: ["allow-once"] });
  if (reason === "expired") await vi.advanceTimersByTimeAsync(5001);
  if (reason === "ended") f.emit("turn.interrupted", {});
  await press();
  expect(f.responses()).toEqual([]);
});

it("skips blank text and discards an answer whose input card was resolved", async () => {
  const f = await open();
  const submit = button("Submit answers");
  f.emit("input.resolved", { inputId: "i" });
  await submit();
  expect(f.responses()).toEqual([]);
  f.emit("input.requested", { ...input, id: "next" });
  phone.fields.get("Comment")?.("  ");
  f.render();
  f.replies["input/respond"] = { inputId: "next", status: "resolved" };
  await button("Submit answers")();
  expect(f.responses()[0]?.params.answers).toEqual([null, null, null]);
});

it("shows the transcript to viewers without a composer and localizes remote failures", async () => {
  const f = await open({}, ["viewer"]);
  expect(phone.fields.has(t("mobile.message"))).toBe(false);
  f.emit("item.completed", { event: { type: "message_end", message: {
    id: "reply", role: "assistant", content: "Session update", createdAt: "2026-01-01T00:00:00Z",
  } } });
  for (const code of ["MODEL_NOT_CONFIGURED", "UNRECOGNIZED_ERROR"]) {
    f.emit("turn.failed", { event: { type: "error", error: { code, message: "private diagnostics" } } });
  }
  await vi.advanceTimersByTimeAsync(50);
  const body = f.render();
  expect(body).toContain("Session update");
  expect(body).toContain(t("mobile.sessionError"));
  expect(body).toContain(renderToStaticMarkup(<span>{t("errors.MODEL_NOT_CONFIGURED")}</span>));
  expect(body).not.toContain("private diagnostics");
  expect(body).not.toContain("UNRECOGNIZED_ERROR");
});

it("renders Markdown tables and URLs in a model reply", async () => {
  const f = await open({}, ["viewer"]);
  f.emit("item.completed", { event: { type: "message_end", message: {
    id: "markdown", role: "assistant",
    content: "| Name | Link |\n| --- | --- |\n| Alpha | https://example.com/docs |",
    createdAt: "2026-01-01T00:00:00Z",
  } } });
  await vi.advanceTimersByTimeAsync(50);
  const body = f.render();
  expect(body).toContain("Alpha");
  expect(body).toContain("https://example.com/docs");
  expect(body).not.toContain("| --- |");
});

it("keeps a failed multiline draft for explicit retry and disables send after acceptance", async () => {
  const f = await open(full, ["controller"]);
  f.emit("turn.completed", {});
  const label = t("chat.send");
  const text = "first\nsecond";
  phone.fields.get(t("mobile.message"))?.(text);
  f.render();
  f.replies["turn/start"] = { accepted: false };
  await button(label)();
  expect(f.render()).toContain(t("chat.relayFailed"));
  const sends = () => f.calls.filter(call => call.method === "turn/start");
  expect(sends()).toHaveLength(1);
  f.replies["turn/start"] = { accepted: true, turn: { id: "next", status: "running", sessionId: "s" } };
  await button(label)();
  expect(sends()).toHaveLength(2);
  expect(sends()[1]?.params.input).toMatchObject({ text });
  expect(f.render()).not.toContain(t("chat.relayFailed"));
  expect(phone.buttons.has(label)).toBe(false);
});

it("opens a cascading model picker: provider first, then only its models, and folds back to the menu", async () => {
  const f = await open({ ...full, relayModels: true }, roles, {
    session: { providerId: "p1", modelId: "m1", thinkingLevel: "off", activeTurnId: undefined },
    replies: {
      "model/list": { providers: [
        { id: "p1", name: "Provider One", models: [
          { modelId: "m1", label: "Model One", reasoning: true, defaultThinkingLevel: "low", thinkingLevels: ["off", "low", "high"] },
          { modelId: "m2", label: "Model Two", thinkingLevels: ["off"] },
        ] },
        { id: "p2", name: "Provider Two", models: [
          { modelId: "m3", label: "Model Three", thinkingLevels: ["off"] },
        ] },
      ] },
      "session/configureModel": { session: {
        id: "s", title: "Session", providerId: "p2", modelId: "m3", thinkingLevel: "off",
      } },
    },
  });
  expect(f.render()).not.toContain("Model One");
  await button(t("mobile.chat.settingsTitle"))();
  const menu = f.render();
  expect(menu).toContain(t("mobile.chat.settingsTitle"));
  expect(menu).toContain("Model One");
  expect(menu).not.toContain("Provider One");
  expect(menu).not.toContain("Model Two");
  await buttonStarting(`${t("chat.model")}: `)();
  const picker = f.render();
  expect(picker).toContain("Provider One");
  expect(picker).toContain("Provider Two");
  expect(picker).toContain("Model One");
  expect(picker).toContain("Model Two");
  expect(picker).not.toContain("Model Three");
  expect(picker).toContain(t("chat.reasoningLevel"));
  await button(t("mobile.sessions.back"))();
  const folded = f.render();
  expect(folded).toContain(t("mobile.chat.settingsTitle"));
  expect(folded).not.toContain("Provider Two");
  expect(folded).not.toContain("Model Two");
  await buttonStarting(`${t("chat.model")}: `)();
  f.render();
  await button("Provider Two")();
  const providerTwo = f.render();
  expect(providerTwo).toContain("Model Three");
  expect(providerTwo).not.toContain("Model Two");
  await button("Model Three")();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.calls.filter((call) => call.method === "session/configureModel")).toEqual([{
    method: "session/configureModel",
    params: { sessionId: "s", providerId: "p2", modelId: "m3", thinkingLevel: "off" },
  }]);
  expect(f.render()).toContain("Model Three");
  await button(t("common.close"))();
  expect(f.render()).not.toContain(t("mobile.chat.settingsTitle"));
});

it("opens the settings menu with a left swipe", async () => {
  const f = await open(full, roles, { session: { activeTurnId: undefined } });
  expect(f.render()).not.toContain(t("mobile.chat.settingsTitle"));
  const pan = phone.pan;
  expect(pan?.onMoveShouldSetPanResponder?.({}, { dx: -60, dy: 2 })).toBe(true);
  expect(pan?.onMoveShouldSetPanResponder?.({}, { dx: 60, dy: 2 })).toBe(false);
  pan?.onPanResponderRelease?.({}, { dx: -60, dy: 2 });
  const body = f.render();
  expect(body).toContain(t("mobile.chat.settingsTitle"));
  expect(body).toContain(t("chat.model"));
});

it("keeps a running process and its thinking hidden until the process and thinking row are opened", async () => {
  const f = await open(full, ["viewer"]);
  f.emit("item.started", { itemType: "message", itemId: "m1", event: { type: "message_start", message: {
    id: "m1", role: "assistant", content: "", thinking: "hidden reasoning",
    createdAt: "2026-01-01T00:00:00Z",
  } } });
  await vi.advanceTimersByTimeAsync(50);
  const body = f.render();
  expect(body).not.toContain(t("chat.thinking"));
  expect(body).not.toContain("hidden reasoning");
  expect(phone.buttons.has(t("chat.thinkingShow"))).toBe(false);
  await buttonStarting(t("chat.processRunning"))();
  const opened = f.render();
  expect(opened).toContain(t("chat.thinking"));
  expect(opened).not.toContain("hidden reasoning");
  expect(phone.buttons.has(t("chat.thinkingShow"))).toBe(true);
  await button(t("chat.thinkingShow"))();
  expect(f.render()).toContain("hidden reasoning");
});

it("keeps tool calls inside a collapsible tool group and expands arguments and diff", async () => {
  const f = await open(full, ["viewer"]);
  f.emit("item.started", { itemType: "tool", itemId: "t1", event: { type: "tool_start", toolCallId: "t1", toolName: "Edit",
    args: { path: "src/a.ts", oldText: "a", newText: "b" } } });
  await vi.advanceTimersByTimeAsync(50);
  const body = f.render();
  expect(body).not.toContain(t("chat.toolEditing"));
  expect(body).not.toContain("src/a.ts");
  await buttonStarting(t("chat.processRunning"))();
  const processOpen = f.render();
  expect(processOpen).not.toContain(t("chat.toolEditing"));
  const toolsLabel = t("chat.processTools", { count: 1 });
  expect(phone.buttons.has(toolsLabel)).toBe(true);
  await button(toolsLabel)();
  const toolsOpen = f.render();
  expect(toolsOpen).toContain(t("chat.toolEditing"));
  expect(toolsOpen).toContain("src/a.ts");
  expect(toolsOpen).not.toContain(t("chat.toolInput"));
  await button(`${t("chat.toolEditing")} src/a.ts`)();
  const expanded = f.render();
  expect(expanded).toContain(t("chat.toolInput"));
  expect(expanded).toContain("oldText");
  expect(expanded).toContain("-a");
  expect(expanded).toContain("+b");
});

it("offers thinking levels in the model panel and changes only the thinking level", async () => {
  const f = await open({ ...full, relayModels: true }, roles, {
    session: { providerId: "p1", modelId: "m1", thinkingLevel: "low", activeTurnId: undefined },
    replies: {
      "model/list": { providers: [{ id: "p1", name: "Provider One", models: [
        { modelId: "m1", label: "Model One", reasoning: true, defaultThinkingLevel: "low", thinkingLevels: ["off", "low", "high"], contextWindow: 200_000 },
      ] }] },
      "session/configureModel": { session: { id: "s", title: "Session", providerId: "p1", modelId: "m1", thinkingLevel: "high" } },
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  await button(t("mobile.chat.settingsTitle"))();
  expect(f.render()).not.toContain(t("chat.reasoningLevel"));
  await buttonStarting(`${t("chat.model")}: `)();
  expect(f.render()).toContain(t("chat.reasoningLevel"));
  await button(`${t("chat.reasoningLevel")}: ${t("mobile.chat.thinkingHigh")}`)();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.calls.filter((call) => call.method === "session/configureModel")).toEqual([{
    method: "session/configureModel",
    params: { sessionId: "s", providerId: "p1", modelId: "m1", thinkingLevel: "high" },
  }]);
});

it("shows every permission mode, disables those above the Host ceiling, and changes the session while a turn is active", async () => {
  const caps = { ...full, relayPermissionMode: true };
  const f = await open(caps, roles, {
    session: { permissionMode: "ask", activeTurnId: "turn" },
    replies: {
      "connection/initialize": {
        server: { hostId: "host" }, capabilities: caps, principal: { roles },
        policy: { remoteMaxPermissionMode: "accept-edits", applyCeilingToPairedDevices: false, approvalLifetimeMs: 120_000 },
      },
      "session/configurePermission": { session: { id: "s", title: "Session", permissionMode: "accept-edits" } },
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.render()).not.toContain(t("mobile.sessions.permissionAsk"));
  await button(t("mobile.chat.settingsTitle"))();
  const menu = f.render();
  expect(menu).toContain(t("chat.permissionMode"));
  expect(menu).toContain(t("mobile.sessions.permissionAsk"));
  expect(menu).toContain(t("mobile.sessions.permissionAcceptEdits"));
  expect(menu).toContain(t("mobile.sessions.permissionAuto"));
  expect(menu).toContain(t("mobile.chat.permissionCeiling", { mode: t("mobile.sessions.permissionAcceptEdits") }));
  expect(phone.buttons.has(t("mobile.sessions.permissionAuto"))).toBe(false);
  await button(t("mobile.sessions.permissionAcceptEdits"))();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.calls.filter((call) => call.method === "session/configurePermission")).toEqual([{
    method: "session/configurePermission",
    params: { sessionId: "s", permissionMode: "accept-edits" },
  }]);
  expect(f.render()).toContain(t("mobile.chat.permissionCeiling", { mode: t("mobile.sessions.permissionAcceptEdits") }));
});

it("puts stop in the send slot while a turn is running and the draft is empty", async () => {
  const caps = { ...full, relayStop: true, turnQueue: true };
  const f = await open(caps, ["controller"]);
  expect(phone.buttons.has(t("chat.stopGenerating"))).toBe(true);
  await button(t("chat.stopGenerating"))();
  expect(f.calls.find((call) => call.method === "turn/stop")?.params).toMatchObject({ sessionId: "s", turnId: "turn" });
  phone.fields.get(t("mobile.message"))?.("follow up");
  f.render();
  expect(phone.buttons.has(t("chat.stopGenerating"))).toBe(false);
  expect(phone.buttons.has(t("chat.relayQueue"))).toBe(true);
});

it("shows context usage as a ring without visible text and opens the breakdown", async () => {
  const f = await open({ ...full, relayModels: true }, roles, {
    session: { activeTurnId: undefined, permissionMode: "ask" },
    replies: {
      "session/attach": { snapshot: {
        session: { id: "s", title: "Session", activeTurnId: undefined, permissionMode: "ask" },
        items: [{ id: "a1", itemType: "message", status: "completed", turnId: "t", createdAt: "2026-01-01T00:00:00Z", content: {
          id: "a1", role: "assistant", content: "Done", createdAt: "2026-01-01T00:00:00Z", providerId: "p1", modelId: "m1",
          usage: { inputTokens: 7_000, outputTokens: 2_000, cacheReadTokens: 1_000, totalTokens: 10_000 },
        } }],
        activeItems: [], pendingApprovals: [], pendingInputs: [], cursor: { epoch: "e", sequence: 0 },
      } },
      "model/list": { providers: [{ id: "p1", name: "Provider One", models: [
        { modelId: "m1", label: "Model One", thinkingLevels: ["off"], contextWindow: 10_000 },
      ] }] },
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  const ringLabel = `${t("chat.usageContextLabel")} 100%`;
  expect(f.render()).not.toContain(t("chat.usageContextLabel"));
  expect(phone.buttons.has(ringLabel)).toBe(true);
  await button(ringLabel)();
  const sheet = f.render();
  expect(sheet).toContain(t("chat.usageProviderUsage"));
  expect(sheet).toContain(t("chat.usageContextTokens", { used: "10k", window: "10k" }));
  expect(sheet).toContain(t("chat.usageInput"));
});

it("shows Team mode in the drawer, loads the roster and toggles under the Host revision", async () => {
  const caps = { ...full, relayManage: true, relayTeam: true };
  const team = {
    sessionId: "s", enabled: false, revision: 2, reviewGate: true,
    members: [{ agent: "explorer", thinkingLevel: "high", tools: ["Read"] }],
  };
  const f = await open(caps, roles, {
    session: { activeTurnId: undefined, permissionMode: "ask" },
    replies: {
      "session/team": { team },
      "session/configureTeam": { team: { ...team, enabled: true, revision: 3 } },
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  await button(t("mobile.chat.settingsTitle"))();
  let body = f.render();
  expect(body).toContain(t("mobile.chat.agentSection"));
  expect(body).toContain(t("mobile.chat.agentGraph"));
  expect(body).toContain(t("mobile.chat.teamMode"));
  expect(body).toContain(t("mobile.chat.teamOffWithCount", { count: 1 }));
  await button(t("mobile.chat.teamMode"))();
  body = f.render();
  expect(body).toContain("explorer");
  expect(body).toContain(t("mobile.chat.thinkingHigh"));
  expect(body).toContain(t("team.reviewGate"));
  await button(t("mobile.chat.teamMode"))();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.calls.filter((call) => call.method === "session/configureTeam")).toEqual([{
    method: "session/configureTeam",
    params: { sessionId: "s", expectedRevision: 2, enabled: true },
  }]);
  body = f.render();
  expect(body).toContain(t("mobile.chat.teamOn"));
  await button(t("mobile.sessions.back"))();
  body = f.render();
  expect(body).toContain(t("mobile.chat.teamOnWithCount", { count: 1 }));
});

it("renders the Agent call graph in the left-swipe menu with nested tool activity", async () => {
  const f = await open(full, roles, {
    session: { activeTurnId: undefined, permissionMode: "ask" },
    items: [
      {
        id: "tool:t1", turnId: "turn", itemType: "tool", status: "completed", createdAt: "2026-01-01T00:00:00Z",
        content: {
          id: "m-task", role: "tool", content: "", toolCallId: "t1", toolName: "Task",
          toolArgs: { agent: "explorer", description: "Inspect code", task: "Read the source tree" },
          toolResult: { content: [{ type: "text", text: "started" }], details: {
            delegationId: "d1", agent: "explorer", modelId: "m1", thinkingLevel: "high", status: "completed",
          } },
          toolStatus: "success", createdAt: "2026-01-01T00:00:00Z",
        },
      },
      {
        id: "tool:n1", turnId: "turn", itemType: "tool", status: "completed", createdAt: "2026-01-01T00:00:01Z",
        parentToolCallId: "t1", agentName: "explorer",
        content: {
          id: "m-read", role: "tool", content: "", toolCallId: "n1", toolName: "Read",
          toolArgs: { path: "src/main.ts" }, toolResult: { content: [{ type: "text", text: "file" }] },
          toolStatus: "success", createdAt: "2026-01-01T00:00:01Z",
        },
      },
    ],
  });
  await vi.advanceTimersByTimeAsync(0);
  await button(t("mobile.chat.settingsTitle"))();
  let body = f.render();
  expect(body).toContain(t("mobile.chat.agentGraphSummary", { total: 1, running: 0 }));
  await button(t("mobile.chat.agentGraph"))();
  body = f.render();
  expect(body).toContain(t("chat.subagentCoordinator"));
  expect(body).toContain("explorer");
  expect(body).toContain("Inspect code");
  expect(body).toContain(t("chat.subagentStatus.completed"));
  expect(body).toContain("m1");
  expect(body).toContain(t("mobile.chat.thinkingHigh"));
  await buttonStarting("explorer ·")();
  body = f.render();
  expect(body).toContain("Read the source tree");
  expect(body).toContain("src/main.ts");
});

it("labels subagent transcript messages with their agent name", async () => {
  const f = await open(full, roles, {
    session: { activeTurnId: undefined, permissionMode: "ask" },
    items: [{
      id: "msg1", turnId: "turn", itemType: "message", status: "completed", createdAt: "2026-01-01T00:00:00Z",
      parentToolCallId: "t1", agentName: "explorer",
      content: { id: "sub1", role: "assistant", content: "Subagent report", createdAt: "2026-01-01T00:00:00Z" },
    }],
  });
  await vi.advanceTimersByTimeAsync(0);
  const body = f.render();
  expect(body).toContain("explorer");
  expect(body).toContain("Subagent report");
});
