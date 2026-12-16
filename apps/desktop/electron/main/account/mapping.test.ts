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
  hostId?: string | null;
}): SnapshotDevice {
  return {
    descriptor: {
      deviceId: input.deviceId,
      label: input.label,
      platform: input.platform ?? "darwin",
      createdAt: input.createdAt ?? "2026-11-30T10:00:00.000Z",
      hostId: input.hostId ?? null,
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
      localApprovalOnly: false,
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

  it("keeps trusted sharing offline even when the relay is reachable", () => {
    const { sharing } = toAccountState({
      snapshot: snapshot({ state: "trusted", sharingEnabled: true }),
      relay: RELAY,
      reachable: true,
      secretProtection: "os",
    });
    assert.deepEqual(sharing, {
      enabled: true,
      status: "offline",
      ceiling: "ask",
      localApprovalOnly: false,
      availableHosts: 0,
      inboundQueued: 0,
      inboundRunning: 0,
    });
  });

  it("requires a ready relay route and a live local bridge to report sharing online", () => {
    const ready = {
      snapshot: snapshot({ sharingEnabled: true, relayHostReady: true }),
      relay: RELAY,
      reachable: true,
      bridgeAvailable: true,
      secretProtection: "os" as const,
    };
    assert.equal(toAccountState(ready).sharing.status, "online");
    assert.equal(toAccountState({ ...ready, bridgeAvailable: false }).sharing.status, "offline");
    assert.equal(toAccountState({ ...ready, reachable: false }).sharing.status, "offline");
    assert.equal(toAccountState({ ...ready, reachable: null }).sharing.status, "offline");
    assert.equal(toAccountState({
      ...ready, snapshot: snapshot({ sharingEnabled: true, relayHostReady: false }),
    }).sharing.status, "offline");
    assert.equal(toAccountState({
      ...ready, snapshot: snapshot({ sharingEnabled: false, relayHostReady: true }),
    }).sharing.status, "off");
  });

  it("ignores a stale sharing flag outside the trusted state", () => {
    const states = ["signedOut", "genesisPending", "pendingPairing", "recoveryReview", "disabled", "removed"] as const;
    for (const state of states) {
      const { sharing } = toAccountState({
        snapshot: snapshot({ state, sharingEnabled: true, relayHostReady: true }),
        bridgeAvailable: true,
        relay: RELAY,
        reachable: true,
        secretProtection: "os",
      });
      assert.equal(sharing.enabled, false, state);
      assert.equal(sharing.status, "off", state);
    }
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
      canGrantVault: false,
    });
    // Before that there is nothing to compare, so P-06 stays closed.
    assert.equal(view(pairing({ state: "joined" })).incoming, undefined);
  });

  it("exposes only the grant capability, based on the joiner's key and the creator's access", () => {
    const self = device({ deviceId: "k3m9x2pq7tvd", label: "MacBook" });
    const other = device({ deviceId: "aaaa1111bbbb", label: "Other" });
    const incoming = (descriptor: NonNullable<PairingSnapshotLike["join"]>["descriptor"], local: SnapshotTrust | null) =>
      toAccountState({
        snapshot: snapshot({ trust: local }),
        relay: RELAY,
        reachable: null,
        secretProtection: "os",
        pairing: pairing({ state: "confirming", join: { descriptor, fingerprint: "abcd-efgh-ijkl" } }),
      }).pairing.incoming;

    const keyed = { label: "Peer", platform: "android", wrapPub: "test-wrapping-key" };
    assert.deepEqual(incoming(keyed, trust([self])), {
      pairingId: "AAECAwQFBgc",
      label: "Peer",
      platform: "android",
      fingerprint: "abcd-efgh-ijkl",
      canGrantVault: true,
    });
    const desktop = { label: "Peer", platform: "darwin" };
    assert.equal(incoming(desktop, trust([self]))?.canGrantVault, false);
    for (const wrapPub of [null, "", "   "]) {
      assert.equal(incoming({ ...desktop, wrapPub }, trust([self]))?.canGrantVault, false);
    }
    for (const local of [null, trust([other]), trust([other, { ...self, vaultAccess: false }])]) {
      assert.equal(incoming(keyed, local)?.canGrantVault, false);
    }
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

  it("shows live status only for trusted devices and paths only for online peers", () => {
    const self = device({ deviceId: "k3m9x2pq7tvd", label: "MacBook" });
    const phone = device({ deviceId: "aaaa1111bbbb", label: "Pixel", platform: "android", vaultAccess: false });
    const backup = device({ deviceId: "cccc2222dddd", label: "Backup" });
    const state = toAccountState({
      snapshot: snapshot({
        trust: trust([backup, phone, self]),
        devicePresence: new Map([
          [self.descriptor.deviceId, { online: true, sharing: false }],
          [phone.descriptor.deviceId, { online: true, sharing: true }],
          ["unknown", { online: true, sharing: true }],
        ]),
      }),
      relay: RELAY,
      reachable: true,
      secretProtection: "os",
      devicePaths: new Map([
        [self.descriptor.deviceId, "relay"],
        [phone.descriptor.deviceId, "p2p"],
        [backup.descriptor.deviceId, "relay"],
      ]),
    });
    assert.equal(state.relay.reachable, true);
    assert.deepEqual(state.devices.map(({ label, online, sharing, path }) => [label, online, sharing, path]), [
      ["MacBook", true, false, undefined],
      ["Pixel", true, true, "p2p"],
      ["Backup", false, false, undefined],
    ]);
    assert.equal(state.devices[1]?.vaultAccess, false);
    assert.equal(state.sharing.enabled, false);
  });

  it("carries no route for a device this host cannot reach", () => {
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

describe("pending devices, withdrawals, alerts and hosts", () => {
  it("maps relay-reported pending rows only while trusted", () => {
    const rows = [
      {
        deviceId: "aaaa1111bbbb",
        label: "Pixel",
        platform: "android",
        createdAt: "2026-11-30T10:00:00.000Z",
        lastSeenAt: "2026-12-01T09:00:00.000Z",
      },
      {
        deviceId: "cccc2222dddd",
        label: "Tablet",
        platform: "ios",
        createdAt: "2026-12-01T08:00:00.000Z",
        lastSeenAt: null,
      },
    ];
    const trusted = toAccountState({
      snapshot: snapshot({ pendingDevices: rows }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.deepEqual(trusted.pendingDevices, [
      {
        deviceId: "aaaa1111bbbb",
        fingerprint: "aaaa-1111-bbbb",
        label: "Pixel",
        platform: "android",
        seenAt: "2026-12-01T09:00:00.000Z",
      },
      {
        deviceId: "cccc2222dddd",
        fingerprint: "cccc-2222-dddd",
        label: "Tablet",
        platform: "ios",
        seenAt: "2026-12-01T08:00:00.000Z",
      },
    ]);
    for (const state of ["signedOut", "pendingPairing", "recoveryReview", "disabled", "removed"] as const) {
      const other = toAccountState({
        snapshot: snapshot({ state, pendingDevices: rows }),
        relay: RELAY,
        reachable: null,
        secretProtection: "os",
      });
      assert.deepEqual(other.pendingDevices, [], state);
    }
  });

  it("maps undelivered withdrawals with the host label from the chain", () => {
    const self = device({ deviceId: "k3m9x2pq7tvd", label: "MacBook" });
    const host = device({ deviceId: "aaaa1111bbbb", label: "Studio", hostId: "host_studio" });
    const state = toAccountState({
      snapshot: snapshot({
        trust: trust([self, host]),
        withdrawals: [
          { targetDeviceId: "aaaa1111bbbb", createdAt: "2026-12-01T09:00:00.000Z" },
          { targetDeviceId: "ffff9999eeee", createdAt: "2026-12-01T08:00:00.000Z" },
        ],
      }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.deepEqual(state.undeliveredWithdrawals, [
      { hostDeviceId: "ffff9999eeee", label: "ffff-9999-eeee", since: "2026-12-01T08:00:00.000Z" },
      { hostDeviceId: "aaaa1111bbbb", label: "Studio", since: "2026-12-01T09:00:00.000Z" },
    ]);

    // P-20: a signed-out device still reports what the other Host never acked.
    const signedOut = toAccountState({
      snapshot: snapshot({
        state: "signedOut",
        email: null,
        trust: trust([self, host]),
        withdrawals: [{ targetDeviceId: "aaaa1111bbbb", createdAt: "2026-12-01T09:00:00.000Z" }],
      }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.deepEqual(signedOut.undeliveredWithdrawals, [
      { hostDeviceId: "aaaa1111bbbb", label: "Studio", since: "2026-12-01T09:00:00.000Z" },
    ]);
  });

  it("derives only the notices the snapshot can prove", () => {
    const self = device({ deviceId: "k3m9x2pq7tvd", label: "MacBook", via: "pairing" });
    const joined = device({
      deviceId: "aaaa1111bbbb",
      label: "iMac",
      via: "recovery",
      createdAt: "2026-11-28T10:00:00.000Z",
    });
    const state = toAccountState({
      snapshot: snapshot({
        trust: {
          devices: new Map([
            [self.descriptor.deviceId, self],
            [joined.descriptor.deviceId, joined],
          ]),
          recovery: { pending: { relayAppendedAt: "2026-12-01T00:00:00.000Z", signer: self.descriptor.deviceId } },
        },
      }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.deepEqual(state.alerts, [
      { id: "recovery_pending", at: "2026-12-04T00:00:00.000Z", kind: "recovery_pending", deviceLabel: "MacBook" },
      {
        id: "recovery_join:aaaa1111bbbb",
        at: "2026-11-28T10:00:00.000Z",
        kind: "recovery_join",
        deviceLabel: "iMac",
      },
    ]);

    // This device itself only wears the recovery-join notice while the review is owed.
    const reviewed = toAccountState({
      snapshot: snapshot({ state: "recoveryReview", trust: trust([{ ...self, via: "recovery" }]) }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.deepEqual(reviewed.alerts, [
      {
        id: "recovery_join:k3m9x2pq7tvd",
        at: "2026-11-30T10:00:00.000Z",
        kind: "recovery_join",
        deviceLabel: "MacBook",
      },
    ]);
    const trusted = toAccountState({
      snapshot: snapshot({ trust: trust([{ ...self, via: "recovery" }]) }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.deepEqual(trusted.alerts, []);

    // A disabled account carries no stale notices.
    const disabled = toAccountState({
      snapshot: snapshot({ state: "disabled", disabledReason: "ledger_invalid", trust: trust([joined]) }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
    });
    assert.deepEqual(disabled.alerts, []);
  });

  it("counts available sharing hosts from online, sharing peers only", () => {
    const self = device({ deviceId: "k3m9x2pq7tvd", label: "MacBook", hostId: "host_self" });
    const sharingHost = device({ deviceId: "aaaa1111bbbb", label: "Studio", hostId: "host_studio" });
    const quietHost = device({ deviceId: "cccc2222dddd", label: "Office", hostId: "host_office" });
    const phone = device({
      deviceId: "eeee3333ffff",
      label: "Pixel",
      platform: "android",
      hostId: null,
    });
    const state = toAccountState({
      snapshot: snapshot({
        trust: trust([self, sharingHost, quietHost, phone]),
        sharingEnabled: true,
        relayHostReady: true,
        devicePresence: new Map([
          [self.descriptor.deviceId, { online: true, sharing: true }],
          [sharingHost.descriptor.deviceId, { online: true, sharing: true }],
          [quietHost.descriptor.deviceId, { online: true, sharing: false }],
          [phone.descriptor.deviceId, { online: true, sharing: true }],
        ]),
      }),
      relay: RELAY,
      reachable: true,
      bridgeAvailable: true,
      secretProtection: "os",
    });
    assert.equal(state.sharing.availableHosts, 1);
    assert.equal(state.sharing.status, "online");
  });
});

describe("vault sync view", () => {
  const withSync = (vaultSync: Parameters<typeof toAccountState>[0]["vaultSync"]) =>
    toAccountState({
      snapshot: snapshot(),
      relay: RELAY,
      reachable: null,
      secretProtection: "os",
      vaultSync,
    }).vaultSync;

  it("falls back to the off view when the sync state is unknown", () => {
    const off = {
      enabled: false,
      backend: null,
      conflicts: 0,
      rollback: false,
      fork: false,
      rotationPending: false,
      authRequired: false,
    };
    assert.deepEqual(withSync(undefined), off);
    assert.deepEqual(withSync(null), off);
    assert.deepEqual(withSync({}), off);
  });

  it("maps an active account backend with its account detail", () => {
    const view = withSync({
      paused: false,
      lastSuccessAt: "2026-12-01T09:00:00.000Z",
      backend: "account",
      account: {
        vaultId: "vault-a",
        authRequired: true,
        rotation: { stagedVaultId: "vault-b", phase: "staged" },
        rollback: { localRevision: "r1", remoteRevision: "r2", detectedAt: "2026-12-01T09:05:00.000Z" },
        fork: { peerDeviceId: "aaaa1111bbbb", peerRevision: "r9" },
      },
      pendingApprovals: [
        { reason: "conflict" },
        { reason: "conflict" },
        { reason: "newDevice" },
      ],
    });
    assert.deepEqual(view, {
      enabled: true,
      backend: "account",
      lastSyncedAt: "2026-12-01T09:00:00.000Z",
      conflicts: 2,
      rollback: true,
      fork: true,
      rotationPending: true,
      authRequired: true,
    });
  });

  it("reports a paused account backend as off and an S3 backend as S3", () => {
    const paused = withSync({
      paused: true,
      backend: "account",
      account: { vaultId: "vault-a" },
    });
    assert.equal(paused.enabled, false);
    assert.equal(paused.backend, "account");
    assert.equal(paused.rollback, false);
    assert.equal(paused.authRequired, false);
    assert.equal("lastSyncedAt" in paused, false);

    const s3 = withSync({ paused: false, backend: "s3", account: { vaultId: "vault-a" } });
    assert.equal(s3.enabled, false);
    assert.equal(s3.backend, "s3");
  });

  it("hides only the notices dismissed on this device", () => {
    const self = device({ deviceId: "k3m9x2pq7tvd", label: "MacBook", via: "recovery" });
    const input = {
      snapshot: snapshot({
        state: "recoveryReview",
        trust: {
          devices: new Map([[self.descriptor.deviceId, self]]),
          recovery: { pending: { relayAppendedAt: "2026-12-01T00:00:00.000Z" } },
        },
      }),
      relay: RELAY,
      reachable: null,
      secretProtection: "os" as const,
    };
    const visible = toAccountState({ ...input, dismissedAlerts: new Set(["recovery_pending"]) });
    assert.deepEqual(visible.alerts.map((alert) => alert.id), [
      "recovery_join:k3m9x2pq7tvd",
    ]);
    const all = toAccountState({
      ...input,
      dismissedAlerts: new Set(["recovery_pending", "recovery_join:k3m9x2pq7tvd"]),
    });
    assert.deepEqual(all.alerts, []);
    // An id that is not an alert changes nothing.
    assert.equal(toAccountState({ ...input, dismissedAlerts: new Set(["other"]) }).alerts.length, 2);
  });
});
