import { emptyAccountDocument } from "@pi-harbor/relay-client/account";
import { expect, it, vi } from "vitest";
import { memoryDocuments } from "../../platform/documents";
import * as session from "./account-session";
import { useAccount } from "./use-account";

// Run mount effects without a React Native runtime. Keep the real session,
// account service, sealed store and startup error handling in this path.
const mount = vi.hoisted(() => ({
  update: vi.fn(),
  cleanup: [] as Array<() => void>,
}));
vi.mock("react", () => ({
  useState: (value: unknown) => [typeof value === "function" ? value() : value, mount.update],
  useRef: (current: unknown) => ({ current }),
  // An effect without a cleanup is legitimate (the account-switch effect has
  // none); only real cleanup functions are collected and run.
  useEffect: (effect: () => unknown) => {
    const cleanup = effect();
    if (typeof cleanup === "function") mount.cleanup.push(cleanup as () => void);
  },
  useMemo: (compute: () => unknown) => compute(),
  useCallback: (callback: unknown) => callback,
}));
vi.mock("react-native", () => ({
  Platform: {},
  AppState: { addEventListener: () => ({ remove: vi.fn() }) },
}));
vi.mock("../../app/relay", () => ({
  buildHasRelay: true,
  relayBuildConfig: { relayOrigin: "https://relay.example.com" },
}));
vi.mock("../../platform/documents-native", () => ({ nativeDocuments: {} }));
vi.mock("../../platform/keystore-native", () => ({ nativeKeystore: { available: async () => true } }));

it("starts signed out after a relay change without reusing or overwriting the old identity", async () => {
  const old = JSON.stringify(emptyAccountDocument("https://previous.example.com", "2026-12-01T00:00:00.000Z"));
  const documents = memoryDocuments({ account: old, settings: JSON.stringify({
    v: 1, sharingEnabled: true, sharingConfirmed: true, theme: "dark", followedSessions: ["old:session"],
  }) });
  mount.update.mockClear();
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  try {
    useAccount({ documents });
    await vi.waitFor(() => expect(mount.update).toHaveBeenCalledWith(expect.objectContaining({ state: "signedOut" })));
    expect(mount.update).toHaveBeenCalledWith(expect.objectContaining({
      sharingEnabled: false, sharingConfirmed: false, theme: "dark", followedSessions: [],
    }));
    expect(await documents.get("account")).toBe(old);
    expect(mount.update).not.toHaveBeenCalledWith("document_rejected");
  } finally {
    for (const cleanup of mount.cleanup.splice(0)) cleanup();
    vi.unstubAllGlobals();
  }
});

it("keeps the account slot intact when startup fails and does not retry as a new phone", async () => {
  const documents = {
    get: vi.fn(async (slot: string) => {
      if (slot === "account") throw new Error("temporary storage failure");
      return null;
    }),
    put: vi.fn(),
    delete: vi.fn(),
  };
  try {
    useAccount({ documents });
    await vi.waitFor(() => expect(mount.update).toHaveBeenCalledWith("document_rejected"));
    expect(documents.delete).not.toHaveBeenCalled();
    expect(documents.put).not.toHaveBeenCalled();
    expect(documents.get.mock.calls.filter(([slot]) => slot === "account")).toHaveLength(1);
  } finally {
    for (const cleanup of mount.cleanup.splice(0)) cleanup();
  }
});

it("ignores unconfirmed sharing and notifies the same account service after a saved switch change", async () => {
  mount.update.mockClear();
  const documents = {
    get: async (slot: string) => slot === "settings" ? JSON.stringify({ v: 1, sharingEnabled: true }) : null,
    put: vi.fn(async () => undefined),
    delete: vi.fn(),
  };
  const start = vi.spyOn(session, "startAccountSession");
  try {
    const controller = useAccount({ documents });
    // Startup is asynchronous and publishes its owner last, after the real
    // session started; an earlier `true` state update is not that signal.
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const startup = await start.mock.results[0]?.value;
    if (!startup?.ok) throw new Error("expected account startup");
    await vi.waitFor(() =>
      expect(mount.update).toHaveBeenCalledWith(expect.objectContaining({ service: startup.service })),
    );
    const sharing = start.mock.calls[0]?.[0].sharing;
    expect(sharing?.()).toBe(false);
    expect(mount.update).toHaveBeenCalledWith(true);
    expect(mount.update).toHaveBeenCalledWith(expect.objectContaining({ sharingEnabled: false, sharingConfirmed: false }));
    const changes: boolean[] = [];
    startup.service.onChange(() => changes.push(sharing?.() ?? false));
    documents.put.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(controller.setSharing(true)).rejects.toThrow("storage unavailable");
    expect(sharing?.()).toBe(false);
    await controller.setSharing(true);
    await controller.setSharing(false);
    expect(changes).toEqual([true, false]);
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    for (const cleanup of mount.cleanup.splice(0)) cleanup();
    start.mockRestore();
  }
});

it("submits once, reports a network failure with its detail and allows a manual retry", async () => {
  mount.update.mockClear();
  const documents = { get: async () => null, put: vi.fn(), delete: vi.fn() };
  const fetch = vi.fn(async () => { throw new TypeError("private transport diagnostic"); });
  vi.stubGlobal("fetch", fetch);
  try {
    const controller = useAccount({ documents });
    // The owner is published last, after the real session started and the
    // startup capability probe already used this transport.
    await vi.waitFor(() =>
      expect(mount.update).toHaveBeenCalledWith(expect.objectContaining({ service: expect.anything() })),
    );
    expect(mount.update).toHaveBeenCalledWith(true);
    // Only the sign-in submissions are counted from here on.
    fetch.mockClear();
    const input = { email: "phone@example.com", password: "test-password" };
    await Promise.all([controller.signIn(input), controller.signIn(input)]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(mount.update).toHaveBeenCalledWith("settings.account.errors.unavailable");
    expect(mount.update).toHaveBeenCalledWith(expect.stringContaining("RELAY_CLIENT_UNREACHABLE"));
    expect(mount.update).toHaveBeenCalledWith(expect.stringContaining("private transport diagnostic"));
    await controller.signIn(input);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    for (const cleanup of mount.cleanup.splice(0)) cleanup();
    vi.unstubAllGlobals();
  }
});

it("keeps a bell tap and an A-12 switch from overwriting each other", async () => {
  mount.update.mockClear();
  const documents = memoryDocuments();
  const start = vi.spyOn(session, "startAccountSession");
  try {
    const controller = useAccount({ documents });
    await vi.waitFor(() => expect(mount.update).toHaveBeenCalledWith(true));
    await Promise.all([
      controller.setFollowedSession("host-1", "s1", true),
      controller.setNotificationPreferences({ keepConnected: false, approvalScope: "mine", showOnLockScreen: true }),
    ]);
    // Both writes landed: neither setter may save a copy captured before the
    // other one did.
    expect(JSON.parse((await documents.get("settings")) ?? "{}")).toMatchObject({
      followedSessions: ["host-1:s1"],
      notifications: { keepConnected: false, approvalScope: "mine", showOnLockScreen: true },
    });
  } finally {
    for (const cleanup of mount.cleanup.splice(0)) cleanup();
    start.mockRestore();
  }
});

it("shows the relay code, HTTP status and message when a sign-in fails", async () => {
  mount.update.mockClear();
  const documents = { get: async () => null, put: vi.fn(), delete: vi.fn() };
  const fetch = vi.fn(async () => new Response("<html>502 Bad Gateway</html>", {
    status: 502,
    headers: { "content-type": "text/html" },
  }));
  vi.stubGlobal("fetch", fetch);
  try {
    const controller = useAccount({ documents });
    await vi.waitFor(() =>
      expect(mount.update).toHaveBeenCalledWith(expect.objectContaining({ service: expect.anything() })),
    );
    await controller.signIn({ email: "phone@example.com", password: "test-password" });
    expect(mount.update).toHaveBeenCalledWith("settings.account.errors.generic");
    expect(mount.update).toHaveBeenCalledWith(
      "RELAY_BAD_REQUEST · HTTP 502 · relay answered HTTP 502 without a readable error body",
    );
  } finally {
    for (const cleanup of mount.cleanup.splice(0)) cleanup();
    vi.unstubAllGlobals();
  }
});
