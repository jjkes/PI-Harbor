import type { ClientTransport } from "@pi-harbor/racp/client";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { createTranslator } from "../app/i18n";
import { themeFor } from "../app/theme";
import { relayHostLinkFactory } from "../features/hosts/relay-link";
import { ConversationScreen } from "./ConversationScreen";

// The Node renderer has no native navigation, stateful mounts or OS credential UI.
// Keep the real screen, UI components, reader, link and RACP framing in this path.
const phone = vi.hoisted(() => ({
  states: [] as unknown[],
  index: 0,
  focus: () => () => {},
  verify: vi.fn<() => Promise<boolean>>(),
  cancel: vi.fn(),
  buttons: new Map<string, () => Promise<void>>(),
  fields: new Map<string, (text: string) => void>(),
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
  NativeModules: { DecisionAuth: { verify: phone.verify, cancel: phone.cancel } },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: ({ children }: { children: ReactNode }) => children,
  ScrollView: ({ children }: { children: ReactNode }) => children,
  ActivityIndicator: () => null,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  FlatList: ({ ListHeaderComponent, data, renderItem }: {
    ListHeaderComponent: ReactNode; data: { id: string }[]; renderItem: (row: { item: unknown }) => ReactNode;
  }) => <>{ListHeaderComponent}{data.map(item => <div key={item.id}>{renderItem({ item })}</div>)}</>,
  Pressable(props: { accessibilityLabel: string; disabled: boolean; onPress: () => Promise<void>; children: ReactNode }) {
    if (!props.disabled) phone.buttons.set(props.accessibilityLabel, props.onPress);
    return props.children;
  },
  TextInput(props: { accessibilityLabel: string; editable: boolean; onChangeText: (text: string) => void }) {
    if (props.editable) phone.fields.set(props.accessibilityLabel, props.onChangeText);
    return null;
  },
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
  phone.verify.mockReset();
  vi.useRealTimers();
});

async function open(capabilities: object = full, granted = roles) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const replies: Record<string, unknown> = {
    "connection/initialize": { server: { hostId: "host" }, capabilities, principal: { roles: granted } },
    "session/attach": { snapshot: { session: { id: "s", title: "Session", activeTurnId: "turn" },
      items: [], activeItems: [], pendingApprovals: [approval], pendingInputs: [input], cursor: { epoch: "e", sequence: 0 } } },
    "events/subscribe": { subscriptionId: "sub", replayComplete: true },
    "approval/respond": { approvalId: "a", status: "resolved", alreadyResolved: false },
    "input/respond": { inputId: "i", status: "resolved" },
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

function button(label: string) {
  const press = phone.buttons.get(label);
  if (!press) throw new Error(`Missing button: ${label}`);
  return press;
}

function verificationGate() {
  let resolve!: (success: boolean) => void;
  const promise = new Promise<boolean>(finish => { resolve = finish; });
  return { resolve, promise };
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

it("negotiates the new bits, requires local verification and sends only the exact allowed decision once", async () => {
  const f = await open({ ...full, relayInputs: false });
  expect(f.calls[0]?.params.capabilities).toMatchObject({ relayApprovals: true, relayInputs: true });
  expect(f.render()).not.toContain("Allow for this chat");
  expect(phone.buttons.has("Submit answers")).toBe(false);
  const press = button("Allow once");
  phone.verify.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("unavailable"));
  await press();
  await press();
  expect(f.responses()).toEqual([]);
  const gate = verificationGate();
  phone.verify.mockReturnValueOnce(gate.promise);
  const pending = press();
  await press();
  expect(f.responses()).toEqual([]);
  gate.resolve(true);
  await pending;
  await press();
  expect(f.responses()).toEqual([{ method: "approval/respond", params: {
    sessionId: "s", turnId: "turn", approvalId: "a", decision: "allow-once", context: { requestId: expect.stringMatching(/\S/) },
  } }]);
  expect(f.render()).not.toContain(approval.summary);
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
  phone.verify.mockResolvedValueOnce(true);
  await button("Submit answers")();
  expect(f.responses()).toEqual([{ method: "input/respond", params: {
    sessionId: "s", turnId: "turn", inputId: "i", answers: [["Blue", "Red"], null, ["details"]],
    context: { requestId: expect.stringMatching(/\S/) },
  } }]);
  expect(f.render()).not.toContain("Pick");
});

it.each(["plan", "goal"])("accepts the live %s intersection without granting a permission mode", async kind => {
  const f = await open();
  const body = f.emit("approval.requested", { ...approval, revision: 2, kind,
    allowedDecisions: ["approve", "reject"], allowedPermissionModes: ["ask"] });
  expect(body).toContain("Approve: Desk · Respond on the Host.");
  expect(phone.buttons.has("Approve")).toBe(false);
  expect(phone.buttons.has("Deny")).toBe(false);
  phone.verify.mockResolvedValueOnce(true);
  await button("Reject")();
  expect(f.responses()[0]?.params).toEqual({ sessionId: "s", turnId: "turn", approvalId: "a", decision: "reject",
    context: { requestId: expect.any(String) } });
});

it.each(["leave", "reconnect", "resolved", "updated", "expired", "ended"])("discards late verification after %s", async reason => {
  const f = await open();
  f.emit("approval.requested", { ...approval, revision: 2, expiresAt: "2026-01-01T00:00:05Z" });
  const gate = verificationGate();
  phone.verify.mockReturnValueOnce(gate.promise);
  const press = button("Deny");
  const pending = press();
  await vi.waitFor(() => expect(phone.verify).toHaveBeenCalledTimes(1));
  if (reason === "leave") leave?.();
  if (reason === "reconnect") { f.drop(); await vi.advanceTimersByTimeAsync(501); }
  if (reason === "resolved") expect(f.emit("approval.resolved", { approvalId: "a" })).not.toContain(approval.summary);
  if (reason === "updated") f.emit("approval.requested", { ...approval, revision: 3, allowedDecisions: ["allow-once"] });
  if (reason === "expired") await vi.advanceTimersByTimeAsync(5001);
  if (reason === "ended") f.emit("turn.interrupted", {});
  gate.resolve(true);
  await pending;
  await press();
  expect(f.responses()).toEqual([]);
});

it("skips blank text and discards a replaced answer while verification is open", async () => {
  const f = await open();
  const gate = verificationGate();
  phone.verify.mockReturnValueOnce(gate.promise);
  const pending = button("Submit answers")();
  await vi.waitFor(() => expect(phone.verify).toHaveBeenCalledTimes(1));
  f.emit("input.resolved", { inputId: "i" });
  gate.resolve(true);
  await pending;
  expect(f.responses()).toEqual([]);
  f.emit("input.requested", { ...input, id: "next" });
  phone.fields.get("Comment")?.("  ");
  f.render();
  phone.verify.mockResolvedValueOnce(true);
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
