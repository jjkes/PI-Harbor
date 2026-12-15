import type {
  RacpApprovalRequest,
  RacpEventEnvelope,
  RacpEventKind,
  RacpInputRequest,
  RacpSessionSnapshot,
} from "@pi-harbor/shared";
import { describe, expect, it } from "vitest";

import { createTranslator } from "../../app/i18n";
import { type MemoryNotificationPort, memoryNotifications } from "../../platform/notifications";
import { type HostNotificationView, type NotificationCenter, NotificationCenter as Center } from "./center";
import { NotificationLedger } from "./dedupe";
import { portDelivery, resolveCopy } from "./delivery";
import type { ForegroundContext } from "./model";
import { defaultNotificationPreferences, type NotificationPreferences } from "./preferences";

/*
 * T-MC-14 + T-MC-16 at the center (android app design §6.1–§6.5): the
 * decision table wired to the dedupe ledger, the delivery port and revocation.
 *
 * The platform port is the real `memoryNotifications` fake and the translator
 * is the shipped en catalog, so a posted notice is checked end to end: id,
 * channel, resolved copy, alert flag — and what the phone does not post.
 */

const t = createTranslator("en");
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const FUTURE = "2026-12-01T13:00:00.000Z";

const HOST: HostNotificationView = {
  hostId: "host",
  hostLabel: "MacBook-Work",
  isApprover: true,
  supportsBackgroundNotifications: true,
  localDeviceId: "phone-1",
  sessionTitle: (sessionId) => (sessionId === "s1" ? "Fix tests" : undefined),
};

function envelope(
  kind: RacpEventKind,
  payload: unknown,
  extra: Partial<RacpEventEnvelope> = {},
): RacpEventEnvelope {
  return {
    eventId: "e1",
    scope: "session",
    sessionId: "s1",
    turnId: "t1",
    epoch: "epoch-1",
    sequence: 1,
    revision: 0,
    kind,
    occurredAt: "2026-12-01T11:59:00.000Z",
    payload,
    ...extra,
  };
}

const approvalPayload: RacpApprovalRequest = {
  id: "a1",
  sessionId: "s1",
  turnId: "t1",
  kind: "tool",
  summary: "Run pnpm test",
  expiresAt: FUTURE,
  revision: 1,
  toolName: "Bash",
  allowedDecisions: ["allow-once", "deny"],
};

const inputPayload: RacpInputRequest = {
  id: "i1",
  sessionId: "s1",
  turnId: "t1",
  expiresAt: FUTURE,
  questions: [{ id: "q1", question: "Which branch?", options: ["main"], multiSelect: false }],
};

function setup(options: {
  readonly preferences?: Partial<NotificationPreferences>;
  readonly foreground?: ForegroundContext;
  readonly followed?: (hostId: string, sessionId: string) => boolean;
  readonly ledger?: NotificationLedger;
  readonly port?: MemoryNotificationPort;
  readonly now?: number;
  readonly onChange?: () => void;
} = {}) {
  const port = options.port ?? memoryNotifications();
  const state = {
    preferences: { ...defaultNotificationPreferences, ...options.preferences } as NotificationPreferences,
    foreground: options.foreground ?? ({ app: "background", viewing: null } as ForegroundContext),
    now: options.now ?? NOW,
  };
  let saved = "";
  const center: NotificationCenter = new Center({
    delivery: portDelivery(port, t),
    preferences: () => state.preferences,
    foreground: () => state.foreground,
    ...(options.followed === undefined ? {} : { followed: options.followed }),
    now: () => state.now,
    ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
    onLedgerChange: (serialized) => {
      saved = serialized;
    },
    ...(options.onChange === undefined ? {} : { onChange: options.onChange }),
  });
  return { center, port, state, savedLedger: () => saved };
}

describe("§6.1/§6.4/§6.5 notification center end to end", () => {
  it("posts an approval notification through the port with the generic lock-screen copy by default", () => {
    const { center, port, savedLedger } = setup();
    const result = center.apply(HOST, envelope("approval.requested", approvalPayload));

    expect(result).toEqual({
      kind: "posted",
      id: "approval:host:a1",
      channel: "reply",
      presentation: "system",
      alert: true,
      copy: {
        titleKey: "notifications.title",
        bodyKey: "mobile.notifications.lockScreenReplies",
        bodyVars: { count: 1 },
      },
    });
    expect(port.posted).toHaveLength(1);
    expect(port.posted[0]).toEqual({
      id: "approval:host:a1",
      channel: "reply",
      title: t("notifications.title"),
      // The lock screen shows only the count: no command, no question, no title (§6.5).
      body: t("mobile.notifications.lockScreenReplies", { count: 1 }),
      alert: true,
    });
    expect(port.posted[0]?.body).not.toContain("pnpm");
    expect(port.posted[0]?.body).not.toContain("Fix tests");
    expect(center.activeNotifications()).toHaveLength(1);
    expect(NotificationLedger.parse(savedLedger()).has("approval:host:a1", NOW)).toBe(true);
  });

  it("shows the real content once A-12's lock-screen switch is on", () => {
    const { center, port } = setup({ preferences: { showOnLockScreen: true } });
    center.apply(HOST, envelope("approval.requested", approvalPayload));
    expect(port.posted[0]?.title).toBe(
      t("notifications.permissionTitle", { sessionTitle: "Fix tests", host: "MacBook-Work" }),
    );
    expect(port.posted[0]?.body).toBe(t("notifications.permissionBody", { toolName: "Bash" }));
  });

  it("updates the same id without alerting again", () => {
    const { center, port } = setup({ preferences: { showOnLockScreen: true } });
    center.apply(HOST, envelope("approval.requested", approvalPayload));
    const repeat = center.apply(HOST, envelope("approval.requested", approvalPayload));

    expect(repeat).toMatchObject({ kind: "updated", id: "approval:host:a1" });
    expect(port.posted.map((notice) => notice.alert)).toEqual([true, false]);
    // Still one notification on the phone, not two.
    expect(center.activeNotifications()).toHaveLength(1);
  });

  it("revokes the approval notification on approval.resolved and the input one on input.resolved", () => {
    const { center, port } = setup();
    center.apply(HOST, envelope("approval.requested", approvalPayload));
    center.apply(HOST, envelope("input.requested", inputPayload));

    const resolved = center.apply(HOST, envelope("approval.resolved", { approvalId: "a1", status: "resolved" }));
    expect(resolved).toEqual({ kind: "revoked", ids: ["approval:host:a1"] });
    expect(port.cancelled).toEqual(["approval:host:a1"]);
    expect(center.activeNotifications().map((entry) => entry.id)).toEqual(["input:host:i1"]);

    const inputResolved = center.apply(HOST, envelope("input.resolved", { inputId: "i1", status: "resolved" }));
    expect(inputResolved).toEqual({ kind: "revoked", ids: ["input:host:i1"] });
    expect(center.activeNotifications()).toEqual([]);
    // Resolving an unknown id is a no-op instead of a cancel call.
    expect(center.apply(HOST, envelope("approval.resolved", { approvalId: "a9" }))).toEqual({ kind: "ignored" });
  });

  it("revokes finished-turn notifications when the user opens the session, and only those", () => {
    const { center, port } = setup({
      preferences: { showOnLockScreen: true },
      now: NOW,
    });
    center.noteLocalTurn("t1");
    center.apply(HOST, envelope("turn.completed", { turn: { id: "t1", sessionId: "s1" } }));
    center.apply(HOST, envelope("input.requested", inputPayload));

    expect(port.posted.map((notice) => notice.id)).toEqual(["turn:host:t1", "input:host:i1"]);
    expect(port.posted[0]?.channel).toBe("done");

    expect(center.opened("host", "s1")).toEqual(["turn:host:t1"]);
    expect(port.cancelled).toEqual(["turn:host:t1"]);
    // The reply notification stays: opening the chat is not answering the card.
    expect(center.activeNotifications().map((entry) => entry.id)).toEqual(["input:host:i1"]);
    // Opening another host's session touches nothing.
    expect(center.opened("other-host", "s1")).toEqual([]);
  });

  it("notifies a followed session's turn even when another device started it", () => {
    const followed = setup({ followed: (hostId, sessionId) => hostId === "host" && sessionId === "s1" });
    const result = followed.center.apply(
      HOST,
      envelope("turn.failed", {
        turn: { id: "t1", sessionId: "s1", error: { code: "PROVIDER_ERROR" } },
        origin: { deviceId: "desktop-1", label: "Mac" },
      }),
    );
    expect(result).toMatchObject({ kind: "posted", id: "turn:host:t1", channel: "done" });
    // Content is hidden by default; the stored entry still carries the real copy.
    expect(followed.center.activeNotifications()[0]?.copy.bodyKey).toBe("notifications.failedBodyWithCode");

    const unfollowed = setup();
    expect(
      unfollowed.center.apply(
        HOST,
        envelope("turn.completed", {
          turn: { id: "t1", sessionId: "s1" },
          origin: { deviceId: "desktop-1", label: "Mac" },
        }),
      ),
    ).toEqual({ kind: "none", reason: "not-local-or-followed" });
    expect(unfollowed.port.posted).toEqual([]);
  });

  it("treats a turn whose origin is this phone as local, and a noted local turn as local too", () => {
    const byOrigin = setup();
    expect(
      byOrigin.center.apply(
        HOST,
        envelope("turn.completed", {
          turn: { id: "t1", sessionId: "s1" },
          origin: { deviceId: "phone-1", label: "Pixel" },
        }),
      ),
    ).toMatchObject({ kind: "posted", id: "turn:host:t1" });

    const byNote = setup();
    byNote.center.noteLocalTurn("t1");
    expect(
      byNote.center.apply(HOST, envelope("turn.canceled", { turn: { id: "t1", sessionId: "s1" } })),
    ).toMatchObject({ kind: "posted", id: "turn:host:t1" });
  });

  it("shows an in-app banner while the app is open on another screen, and remembers the id", () => {
    const { center, port, state } = setup({ foreground: { app: "foreground", viewing: null } });
    const result = center.apply(HOST, envelope("approval.requested", approvalPayload));
    expect(result).toMatchObject({ kind: "posted", presentation: "banner", id: "approval:host:a1" });
    expect(port.posted).toEqual([]);
    expect(center.banners().map((entry) => entry.id)).toEqual(["approval:host:a1"]);

    // Once the user leaves the app, the same approval does not pop as new.
    state.foreground = { app: "background", viewing: null };
    expect(center.apply(HOST, envelope("approval.requested", approvalPayload))).toMatchObject({
      kind: "updated",
      id: "approval:host:a1",
    });
    expect(port.posted.map((notice) => notice.alert)).toEqual([false]);

    expect(center.dismiss("approval:host:a1")).toBe(true);
    expect(center.banners()).toEqual([]);
    expect(center.dismiss("approval:host:a1")).toBe(false);
  });

  it("reports every change of the active set, so the app can redraw its banners", () => {
    let changes = 0;
    const { center } = setup({
      foreground: { app: "foreground", viewing: null },
      onChange: () => { changes += 1; },
    });
    center.apply(HOST, envelope("approval.requested", approvalPayload));
    expect(changes).toBe(1);
    center.apply(HOST, envelope("input.requested", inputPayload));
    expect(changes).toBe(2);
    // `approval.resolved` revokes the reply banner; the app hears about it.
    expect(center.apply(HOST, envelope("approval.resolved", { approvalId: "a1" }))).toMatchObject({ kind: "revoked" });
    expect(changes).toBe(3);
    expect(center.opened("host", "s1")).toEqual([]);
    expect(changes).toBe(3);
    expect(center.dismiss("input:host:i1")).toBe(true);
    expect(changes).toBe(4);
    // Nothing was active any more, so nothing is reported.
    expect(center.dismiss("input:host:i1")).toBe(false);
    expect(changes).toBe(4);
  });

  it("keeps a closed banner closed when the same event is replayed", () => {
    const { center } = setup({ foreground: { app: "foreground", viewing: null } });
    center.apply(HOST, envelope("approval.requested", approvalPayload));
    expect(center.dismiss("approval:host:a1")).toBe(true);
    // §6.4: a replayed id only updates in place; it must not resurrect a banner
    // the user closed.
    expect(center.apply(HOST, envelope("approval.requested", approvalPayload))).toMatchObject({ kind: "updated" });
    expect(center.banners()).toEqual([]);
    // The center still tracks it, so a resolution still revokes it.
    expect(center.activeNotifications().map((entry) => entry.id)).toEqual(["approval:host:a1"]);
    expect(center.apply(HOST, envelope("approval.resolved", { approvalId: "a1" }))).toMatchObject({ kind: "revoked" });
  });

  it("drops every active notification when the account on this phone changes", () => {
    const { center, port } = setup({ foreground: { app: "foreground", viewing: null } });
    center.apply(HOST, envelope("approval.requested", approvalPayload));
    center.apply(HOST, envelope("input.requested", inputPayload));
    expect(center.dismiss("approval:host:a1")).toBe(true);

    expect(center.clear()).toEqual(["input:host:i1"]);
    expect(center.activeNotifications()).toEqual([]);
    expect(center.banners()).toEqual([]);
    expect(port.cancelled).toEqual(["approval:host:a1", "input:host:i1"]);
    // A dismissal from the previous account does not hide the next one's banner.
    center.apply(HOST, envelope("approval.requested", { ...approvalPayload, id: "a2" }));
    expect(center.banners().map((entry) => entry.id)).toEqual(["approval:host:a2"]);
  });

  it("suppresses anything while the app is watching that exact conversation", () => {
    const { center, port } = setup({ foreground: { app: "foreground", viewing: { hostId: "host", sessionId: "s1" } } });
    expect(center.apply(HOST, envelope("approval.requested", approvalPayload))).toEqual({
      kind: "none",
      reason: "watching-this-session",
    });
    expect(center.apply(HOST, envelope("input.requested", inputPayload))).toEqual({
      kind: "none",
      reason: "watching-this-session",
    });
    expect(port.posted).toEqual([]);
    expect(center.activeNotifications()).toEqual([]);
  });

  it("does nothing for a Host without eventKindFilter", () => {
    const { center, port } = setup();
    const unsupported = { ...HOST, supportsBackgroundNotifications: false };
    expect(center.apply(unsupported, envelope("approval.requested", approvalPayload))).toEqual({
      kind: "none",
      reason: "host-unsupported",
    });
    expect(port.posted).toEqual([]);
  });

  it("honours the approver role and A-12's approval scope", () => {
    const notApprover = setup();
    expect(
      notApprover.center.apply({ ...HOST, isApprover: false }, envelope("approval.requested", approvalPayload)),
    ).toEqual({ kind: "none", reason: "not-approver-not-local" });

    const mine = setup({ preferences: { approvalScope: "mine", showOnLockScreen: true } });
    expect(mine.center.apply(HOST, envelope("approval.requested", approvalPayload))).toEqual({
      kind: "none",
      reason: "approval-scope-mine",
    });
    expect(mine.port.posted).toEqual([]);
  });

  it("posts generic copy with a count of the active notifications in that channel", () => {
    const { center, port } = setup();
    center.apply(HOST, envelope("approval.requested", approvalPayload));
    center.apply(HOST, envelope("input.requested", inputPayload));
    expect(port.posted.map((notice) => notice.body)).toEqual([
      t("mobile.notifications.lockScreenReplies", { count: 1 }),
      t("mobile.notifications.lockScreenReplies", { count: 2 }),
    ]);

    center.apply(HOST, envelope("turn.completed", { turn: { id: "t1", sessionId: "s1" }, origin: { deviceId: "phone-1" } }));
    expect(port.posted[2]?.body).toBe(t("mobile.notifications.lockScreenDone", { count: 1 }));
    expect(port.posted[2]?.title).toBe(t("notifications.title"));
  });

  it("does not alert again after a restart with the ledger read back", () => {
    const first = setup();
    first.center.apply(HOST, envelope("approval.requested", approvalPayload));
    const restored = NotificationLedger.parse(first.savedLedger());

    const second = setup({ ledger: restored, preferences: { showOnLockScreen: true } });
    const result = second.center.apply(HOST, envelope("approval.requested", approvalPayload));
    expect(result).toMatchObject({ kind: "updated", id: "approval:host:a1" });
    expect(second.port.posted).toHaveLength(1);
    expect(second.port.posted[0]?.alert).toBe(false);
  });
});

describe("§6.4 cursor reset: rebuild “needs reply”, never backfill completions", () => {
  const snapshot: RacpSessionSnapshot = {
    session: {
      id: "s1",
      title: "Fix tests",
      mode: "agent",
      status: "waiting_permission",
      planningState: "inactive",
      permissionMode: "ask",
      queuedTurnIds: [],
      revision: 4,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T11:00:00.000Z",
    },
    queuedTurns: [],
    items: [],
    activeItems: [],
    pendingApprovals: [approvalPayload],
    pendingInputs: [inputPayload],
    hasMoreHistory: false,
    cursor: { epoch: "epoch-1", sequence: 12 },
    revision: 4,
    generatedAt: "2026-12-01T12:00:00.000Z",
  };

  it("rebuilds pending approvals and inputs from the snapshot", () => {
    const { center, port } = setup({ ledger: new NotificationLedger() });
    const results = center.rebuildFromSnapshot(HOST, snapshot);
    expect(results.map((result) => (result.kind === "posted" ? result.id : result.kind))).toEqual([
      "approval:host:a1",
      "input:host:i1",
    ]);
    expect(port.posted.map((notice) => notice.channel)).toEqual(["reply", "reply"]);
  });

  it("does not backfill a completion the phone missed while offline", () => {
    const { center, port } = setup();
    // Only “needs reply” requests can come out of a snapshot rebuild.
    const rebuilt = center.rebuildFromSnapshot(HOST, snapshot);
    expect(rebuilt.map((result) => (result.kind === "posted" ? result.id : result.kind))).toEqual([
      "approval:host:a1",
      "input:host:i1",
    ]);

    // A turn that finished while the phone was offline never appears in a rebuild.
    center.noteLocalTurn("t-old");
    center.apply(
      HOST,
      envelope("turn.completed", { turn: { id: "t-old", sessionId: "s1" } }, { turnId: "t-old" }),
    );
    center.opened("host", "s1");
    const afterReconnect = center.rebuildFromSnapshot(HOST, snapshot);
    expect(afterReconnect.every((result) => result.kind === "updated")).toBe(true);
    expect(afterReconnect.some((result) => result.kind === "posted")).toBe(false);
    // The already-delivered completion was alerted once, not again on reconnect.
    expect(port.posted.filter((notice) => notice.id === "turn:host:t-old")).toHaveLength(1);
  });

  it("skips expired pending requests and dedupes ids already rebuilt", () => {
    const { center, port } = setup();
    const expired: RacpSessionSnapshot = {
      ...snapshot,
      pendingApprovals: [{ ...approvalPayload, id: "a2", expiresAt: "2026-12-01T11:00:00.000Z" }],
    };
    // The expired approval is skipped; only the pending input is rebuilt.
    expect(center.rebuildFromSnapshot(HOST, expired).map((result) => result.kind)).toEqual(["posted"]);

    // The next rebuild sees the approval for the first time and only updates the input.
    expect(center.rebuildFromSnapshot(HOST, snapshot)).toEqual([
      { kind: "posted", id: "approval:host:a1", channel: "reply", presentation: "system", alert: true, copy: expect.anything() },
      { kind: "updated", id: "input:host:i1", copy: expect.anything() },
    ]);
    expect(port.posted.map((notice) => [notice.id, notice.alert])).toEqual([
      ["input:host:i1", true],
      ["approval:host:a1", true],
      ["input:host:i1", false],
    ]);
  });
});

describe("copy resolution", () => {
  it("resolves a keyed copy through the catalog and leaves unknown keys visible", () => {
    expect(
      resolveCopy(t, {
        titleKey: "notifications.completedTitle",
        titleVars: { sessionTitle: "Fix tests" },
        bodyKey: "notifications.completedBody",
      }),
    ).toEqual({ title: "Fix tests finished", body: "The chat finished successfully." });
    // `mobile.notifications.*` keys ship in the catalog now, so use a key no
    // catalog carries: a missing key must stay visible as its own path.
    const missing = "mobile.notifications.missingKeyForTest";
    expect(resolveCopy(t, { titleKey: missing, bodyKey: "x" })).toEqual({
      title: missing,
      body: "x",
    });
  });
});
