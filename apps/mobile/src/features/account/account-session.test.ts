import { memoryAccountStore } from "@pi-harbor/relay-client/account";
import { describe, expect, it } from "vitest";

import type { KeystoreBridge } from "../../platform/keystore";
import { createSharingSwitch, MOBILE_PLATFORM, startAccountSession } from "./account-session";

/*
 * T-MC-17 and the mobile preconditions of §3.4 / §1.4: no relay means nothing is
 * sent, and no usable Android Keystore means no sign-in at all — the app never
 * falls back to a weaker protector the way Desktop may.
 */

const ORIGIN = "https://relay.example.com";

type FakeKeystore = KeystoreBridge & { readonly calls: string[] };

function fakeKeystore(options: { available: boolean }): FakeKeystore {
  const calls: string[] = [];
  return {
    calls,
    async available() {
      calls.push("available");
      return options.available;
    },
    async seal(name, plaintext) {
      calls.push(`seal:${name}`);
      return plaintext;
    },
    async open(name, sealed) {
      calls.push(`open:${name}`);
      return sealed;
    },
  };
}

describe("account session startup", () => {
  it("refuses a build without a relay before touching the keystore or the network", async () => {
    const keystore = fakeKeystore({ available: true });
    let fetched = 0;
    const startup = await startAccountSession({
      relayOrigin: null,
      keystore,
      store: memoryAccountStore(),
      deviceLabel: "Pixel 8",
      sharing: () => false,
      fetch: async () => {
        fetched += 1;
        throw new Error("must not reach the network");
      },
    });

    expect(startup).toEqual({ ok: false, reason: "relay_not_configured" });
    expect(keystore.calls).toEqual([]);
    expect(fetched).toBe(0);
  });

  it("refuses sign-in when the Android Keystore is unusable (T-MC-17)", async () => {
    const keystore = fakeKeystore({ available: false });
    let fetched = 0;
    const startup = await startAccountSession({
      relayOrigin: ORIGIN,
      keystore,
      store: memoryAccountStore(),
      deviceLabel: "Pixel 8",
      sharing: () => false,
      fetch: async () => {
        fetched += 1;
        throw new Error("must not reach the network");
      },
    });

    expect(startup).toEqual({ ok: false, reason: "keystore_unavailable" });
    expect(keystore.calls).toEqual(["available"]);
    expect(fetched).toBe(0);
  });

  it("builds the account service on the OS protector without any request", async () => {
    const keystore = fakeKeystore({ available: true });
    let fetched = 0;
    const startup = await startAccountSession({
      relayOrigin: ORIGIN,
      keystore,
      store: memoryAccountStore(),
      deviceLabel: "Pixel 8",
      sharing: () => false,
      fetch: async () => {
        fetched += 1;
        throw new Error("must not reach the network");
      },
    });

    expect(startup.ok).toBe(true);
    if (!startup.ok) return;
    // "os", never "fallback": the app does not weaken the protector (§3.4).
    expect(startup.service.getSnapshot().secretProtection).toBe("os");
    expect(startup.service.getSnapshot().state).toBe("signedOut");
    expect(fetched).toBe(0);
    expect(MOBILE_PLATFORM).toBe("android");
  });
});

describe("sharing switch", () => {
  it("starts closed and reports the value the account service reads", () => {
    const sharing = createSharingSwitch();
    expect(sharing.isEnabled()).toBe(false);
    sharing.setEnabled(true);
    expect(sharing.isEnabled()).toBe(true);
  });
});
