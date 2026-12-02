/*
 * Unit tests for the pure snapshot -> `AccountState` mapping (detailed design
 * §7.2, T-DM-02 adjacent). They run under the desktop package's own runner
 * (`node --test`, apps/desktop/package.json:20), so no Electron API and no
 * renderer code is involved: a fake snapshot stands in for the relay client.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AccountState } from "@pi-harbor/shared";
import { deviceFingerprint } from "@pi-harbor/shared";
import {
  type AccountSnapshotLike,
  type PairingSnapshotLike,
  type SnapshotDevice,
  type SnapshotTrust,
  toAccountState,
  toDevices,
} from "./mapping.ts";

const RELAY = { relayOrigin: "https://relay.example.com", displayName: "Home relay" };

function device(input: {
  deviceId: string;
  label: string;
  platform?: string;
  createdAt?: string;
  via?: SnapshotDevice["via"];
  vaultAccess?: boolean;
  lastSignedSeq?: number;
}): SnapshotDevice {
  return {
    descriptor: {
      deviceId: input.deviceId,
      label: input.label,
      platform: input.platform ?? "darwin",
      createdAt: input.createdAt ?? "2026-11-30T10:00:00.000Z",
    },
    vaultAccess: input.vaultAccess ?? true,
    via: input.via ?? "genesis",
    lastSignedSeq: input.lastSignedSeq ?? 0,
  };
}

function trust(devices: SnapshotDevice[]): SnapshotTrust {
  return {
    devices: new Map(devices.map((entry) => [entry.descriptor.deviceId, entry])),
    recovery: {},
  };
}

function snapshot(overrides: Partial<AccountSnapshotLike> = {}): AccountSnapshotLike {
  return {
    state: "trusted",
    disabledReason: null,
    email: "owner@example.com",
    deviceId: "k3m9x2pq7tvd",
    deviceLabel: "MacBook",
    platform: "darwin",
    secretProtection: "os",
    trust: null,
    ...overrides,
  };
}

describe("toAccountState", () => {
  it("renders a signed-out state before the service has loaded anything", () => {
    const state = toAccountState({
      snapshot: null,
      relay: RELAY,
      reachable: null,
      secretProtection: "fallback",
    });

    assert.equal(state.trust, "signedOut");
    assert.equal(state.email, null);
    assert.equal(state.self, undefined);
    assert.equal(state.disabledReason, undefined);
    assert.deepEqual(state.devices, []);
    assert.equal(state.secretProtection, "fallback");
    assert.deepEqual(state.relay, {
      configured: true,
      origin: "https://relay.example.com",
      displayName: "Home relay",
      reachable: null,
    });
  });

  it("maps a trusted account with devices, self first", () => {
    const self = device({ deviceId: "k3m9x2pq7tvd", label: "MacBook", via: "genesis" });
    const phone = device({
      deviceId: "aaaa1111bbbb",
      label: "Pixel",
      platform: "android",
      createdAt: "2026-11-01T08:30:00.000Z",
      via: "pairing",
      vaultAccess: false,
    });
    const backup = device({
      deviceId: "cccc2222dddd",
      label: "Studio",
      platform: "linux",
      createdAt: "2026-10-01T08:30:00.000Z",
      via: "recovery",
    });

    const state = toAccountState({
      snapshot: snapshot({ trust: trust([phone, backup, self]) }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });

    assert.equal(state.trust, "trusted");
    assert.equal(state.email, "owner@example.com");
    assert.deepEqual(state.self, {
      deviceId: "k3m9x2pq7tvd",
      fingerprint: "k3m9-x2pq-7tvd",
      label: "MacBook",
      platform: "darwin",
    });
    // Self sorts first, then the remaining devices by label.
    assert.deepEqual(
      state.devices.map((entry) => entry.label),
      ["MacBook", "Pixel", "Studio"],
    );
    assert.deepEqual(
      state.devices.map((entry) => entry.isSelf),
      [true, false, false],
    );
    assert.deepEqual(
      state.devices.map((entry) => entry.via),
      ["genesis", "pairing", "recovery"],
    );
    assert.deepEqual(state.devices[1], {
      deviceId: "aaaa1111bbbb",
      fingerprint: "aaaa-1111-bbbb",
      label: "Pixel",
      platform: "android",
      joinedAt: "2026-11-01T08:30:00.000Z",
      via: "pairing",
      isSelf: false,
      online: false,
      sharing: false,
      vaultAccess: false,
    });
    assert.equal(state.disabledReason, undefined);
  });

  it("formats the fingerprint in groups of four", () => {
    // The shared helper stays the single source of truth for the format.
    assert.equal(deviceFingerprint("k3m9x2pq7tvdzzzz"), "k3m9-x2pq-7tvd");
    assert.equal(deviceFingerprint("k3m9x2pq7tvd"), "k3m9-x2pq-7tvd");
    // A short id yields fewer groups instead of padding.
    assert.equal(deviceFingerprint("abcd"), "abcd");
    assert.equal(deviceFingerprint("abcdefgh"), "abcd-efgh");

    const state = toAccountState({
      snapshot: snapshot({ trust: trust([device({ deviceId: "k3m9x2pq7tvd", label: "MacBook" })]) }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.equal(state.devices[0]?.fingerprint, "k3m9-x2pq-7tvd");
  });

  it("reports the relay as unconfigured when the build has no origin", () => {
    const state = toAccountState({
      snapshot: snapshot({ state: "signedOut", deviceId: null, deviceLabel: null, platform: null }),
      relay: { relayOrigin: null, displayName: null },
      reachable: null,
      secretProtection: "os",
    });

    assert.deepEqual(state.relay, {
      configured: false,
      origin: null,
      displayName: null,
      reachable: null,
    });
    assert.deepEqual(state.devices, []);
    assert.equal(state.self, undefined);
  });

  it("keeps the disabled reason only while the account is disabled", () => {
    const disabled = toAccountState({
      snapshot: snapshot({ state: "disabled", disabledReason: "ledger_fork" }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.equal(disabled.trust, "disabled");
    assert.equal(disabled.disabledReason, "ledger_fork");

    const trusted = toAccountState({
      snapshot: snapshot({ state: "trusted", disabledReason: "ledger_invalid" }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.equal(trusted.disabledReason, undefined);
  });

  it("maps the folded recovery key and keeps every unimplemented view empty", () => {
    const active = toAccountState({
      snapshot: snapshot({ trust: { devices: new Map(), recovery: { active: { signPub: "x" } } } }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.equal(active.recovery.state, "active");

    const pending = toAccountState({
      snapshot: snapshot({
        trust: {
          devices: new Map(),
          recovery: { pending: { relayAppendedAt: "2026-11-30T00:00:00.000Z" } },
        },
      }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    // A replacement inside its wait reports when it takes effect (§3.9, P-10).
    assert.deepEqual(pending.recovery, {
      state: "pending",
      effectiveAt: "2026-12-03T00:00:00.000Z",
    });

    const unset = toAccountState({
      snapshot: snapshot({ trust: trust([]) }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.deepEqual(unset.pendingDevices, []);
    assert.deepEqual(unset.pairing, {});
    assert.deepEqual(unset.removals, []);
    assert.deepEqual(unset.undeliveredWithdrawals, []);
    assert.deepEqual(unset.alerts, []);
    assert.deepEqual(unset.sharing, {
      enabled: false,
      status: "off",
      ceiling: "ask",
      localApprovalOnly: true,
      availableHosts: 0,
      inboundQueued: 0,
      inboundRunning: 0,
    });
    assert.deepEqual(unset.vaultSync, {
      enabled: false,
      backend: null,
      conflicts: 0,
      rollback: false,
      fork: false,
      rotationPending: false,
      authRequired: false,
    });
  });

  it("never carries a secret-bearing field", () => {
    const state: AccountState = toAccountState({
      snapshot: snapshot({
        trust: trust([device({ deviceId: "k3m9x2pq7tvd", label: "MacBook" })]),
      }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    const serialized = JSON.stringify(state);
    for (const forbidden of [
      "accessToken",
      "refreshToken",
      "signSeed",
      "signPub",
      "noiseSecret",
      "wrapSecret",
      "recoveryKey",
      "pairingCode",
    ]) {
      assert.ok(!serialized.includes(forbidden), `AccountState must not carry ${forbidden}`);
    }
  });
});

describe("pairing view", () => {
  const pairing = (overrides: Partial<PairingSnapshotLike> = {}): PairingSnapshotLike => ({
    role: "creator",
    pairingId: "AAECAwQFBgc",
    state: "created",
    expiresAt: "2026-12-01T08:05:00.000Z",
    ...overrides,
  });

  const view = (mailbox: PairingSnapshotLike | null) =>
    toAccountState({ snapshot: snapshot(), relay: RELAY, reachable: null, secretProtection: "os", pairing: mailbox })
      .pairing;

  it("reports an open mailbox as outgoing, so P-05 can count down", () => {
    assert.deepEqual(view(pairing()), {
      outgoing: {
        pairingId: "AAECAwQFBgc",
        expiresAt: "2026-12-01T08:05:00.000Z",
        state: "open",
      },
    });
  });

  it("shows the incoming device only once `mac1` was verified", () => {
    const confirmed = view(
      pairing({
        state: "confirming",
        join: {
          descriptor: { label: "Pixel 8", platform: "android" },
          fingerprint: "k3m9-x2pq-7tvd",
        },
      }),
    );
    assert.deepEqual(confirmed.incoming, {
      pairingId: "AAECAwQFBgc",
      label: "Pixel 8",
      platform: "android",
      fingerprint: "k3m9-x2pq-7tvd",
    });
    // Before that there is nothing to compare, so P-06 stays closed.
    assert.equal(view(pairing({ state: "joined" })).incoming, undefined);
  });

  it("maps a cancelled or expired mailbox to the state the dialog names", () => {
    assert.equal(view(pairing({ state: "cancelled" })).outgoing?.state, "invalidated");
    assert.equal(view(pairing({ state: "expired" })).outgoing?.state, "expired");
  });

  it("reports no mailbox for a joiner, an accepted pairing, or nothing at all", () => {
    assert.deepEqual(view(pairing({ role: "joiner", state: "waitingAccept" })), {});
    assert.deepEqual(view(pairing({ state: "accepted" })), {});
    assert.deepEqual(view(null), {});
    assert.deepEqual(
      toAccountState({ snapshot: null, relay: RELAY, reachable: null, secretProtection: "os" }).pairing,
      {},
    );
  });

  it("never carries the pairing code", () => {
    const serialized = JSON.stringify(
      toAccountState({
        snapshot: snapshot(),
        relay: RELAY,
        reachable: null,
        secretProtection: "os",
        pairing: pairing({ state: "confirming" }),
      }),
    );
    // `AccountPairingView` has no field for it; `PairingSnapshotLike` cannot
    // smuggle one in because the mapping copies named fields only.
    assert.ok(!serialized.includes("K3M9-X2PQ-7TVD-C4HN-8RSW"));
  });
});

describe("toDevices", () => {
  it("returns nothing without a trust state", () => {
    assert.deepEqual(toDevices(null, "k3m9x2pq7tvd"), []);
  });

  it("marks no device as self when the snapshot has no device id", () => {
    const devices = toDevices(trust([device({ deviceId: "k3m9x2pq7tvd", label: "MacBook" })]), null);
    assert.equal(devices.length, 1);
    assert.equal(devices[0]?.isSelf, false);
  });

  it("carries no route for a device this host cannot reach", () => {
    // Presence is not implemented (detailed design §2.8), so every row is
    // offline today. A route the port reports for such a device must not reach
    // the renderer: the row would claim a connection it does not have.
    const devices = toDevices(
      trust([device({ deviceId: "k3m9x2pq7tvd", label: "MacBook" })]),
      null,
      new Map([["k3m9x2pq7tvd", "p2p"]]),
    );
    assert.equal(devices[0]?.online, false);
    assert.deepEqual(Object.keys(devices[0] ?? {}).filter((key) => key === "path"), []);
  });

  it("adds no route key when the port knows nothing", () => {
    const devices = toDevices(
      trust([device({ deviceId: "k3m9x2pq7tvd", label: "MacBook" })]),
      null,
      new Map(),
    );
    assert.equal(devices[0]?.path, undefined);
    assert.ok(!("path" in (devices[0] ?? {})), "an unknown route is absent, not undefined");
  });
});
