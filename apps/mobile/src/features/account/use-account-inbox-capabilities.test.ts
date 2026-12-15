import { expect, it, vi } from "vitest";

import { memoryDocuments } from "../../platform/documents";
import { DirectedPairing } from "./directed-pairing";
import { useAccount } from "./use-account";

/*
 * §5: the inbox is built after the session started, while the capability probe
 * may already have answered. A newly created inbox must still receive the
 * capability setting the relay last reported, or a signed-in cold start never
 * polls on a timer and an idle phone never finds a new invitation.
 *
 * The probe here answers before the inbox exists, which is exactly the cold
 * start case the effect alone cannot cover.
 */

const mount = vi.hoisted(() => ({ cleanup: [] as Array<() => void> }));

const fake = vi.hoisted(() => {
  const snapshot = { accountId: "account-1", deviceId: "phone-1", state: "trusted" };
  const listeners: Array<(next: typeof snapshot) => void> = [];
  const service = {
    onChange: (listener: (next: typeof snapshot) => void) => {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    start: async () => {
      for (const listener of [...listeners]) listener(snapshot);
      // The probe answers while `start` is still running, before the inbox exists.
      for (let index = 0; index < 5; index += 1) await Promise.resolve();
    },
    getSnapshot: () => snapshot,
    accountCapabilities: async () => ({ directedPairing: true }),
    refreshControlAuthorization: async () => undefined,
    refreshSharing: () => {},
    dispose: async () => undefined,
  };
  return { service, startAccountSession: vi.fn(async () => ({ ok: true, service })) };
});

vi.mock("react", () => ({
  useState: (value: unknown) => [typeof value === "function" ? value() : value, vi.fn()],
  useRef: (current: unknown) => ({ current }),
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
  relayAddressLabel: () => "relay.example.com",
}));
vi.mock("../../platform/documents-native", () => ({ nativeDocuments: {} }));
vi.mock("../../platform/keystore-native", () => ({ nativeKeystore: { available: async () => true } }));
vi.mock("./account-session", () => ({ startAccountSession: fake.startAccountSession }));

it("gives an inbox built after the probe answered the capability it already read", async () => {
  const setSupported = vi.spyOn(DirectedPairing.prototype, "setSupported");
  try {
    useAccount({ documents: memoryDocuments() });
    await vi.waitFor(() => expect(fake.startAccountSession).toHaveBeenCalledTimes(1));
    // The probe already answered, so the inbox has to be told on creation.
    await vi.waitFor(() => expect(setSupported).toHaveBeenCalledWith(true));
    expect(setSupported).toHaveBeenLastCalledWith(true);
  } finally {
    for (const cleanup of mount.cleanup.splice(0)) cleanup();
    setSupported.mockRestore();
  }
});
