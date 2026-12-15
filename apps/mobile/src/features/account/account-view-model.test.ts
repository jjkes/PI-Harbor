import type { AccountSnapshot, AccountState } from "@pi-harbor/relay-client/account";
import type { TrustedDevice, TrustState } from "@pi-harbor/relay-client/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type AccountViewInput, accountView, gateMessageKey, type StartupFailure } from "./account-view-model";
import { ControlCodes, type ControlCodeView } from "./control-codes";

/*
 * MC-10's screen model (android app design §4, §7.1): every account state maps to
 * exactly one gate, A-13 lists the account's devices with the phone first, and
 * the sharing switch is only usable once this device is trusted.
 *
 * The fixtures are real `AccountSnapshot` / `TrustState` values, so a change to
 * the account client's shape breaks this test instead of silently rendering an
 * empty screen.
 */

const SELF = "k3m9x2pq7tvdaaaaaaaaaaaaaa";
const SIGN_PUB = "A".repeat(43);
const HOST = "h0st0000000000000000000000";

function descriptor(deviceId: string, label: string, hostId: string | null): TrustedDevice["descriptor"] {
  return {
    deviceId,
    label,
    platform: hostId === null ? "android" : "darwin",
    signPub: SIGN_PUB,
    noisePub: SIGN_PUB,
    wrapPub: hostId === null ? null : SIGN_PUB,
    hostId,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

function trusted(
  deviceId: string,
  label: string,
  options: { readonly hostId?: string | null; readonly vaultAccess?: boolean; readonly addedSeq?: number } = {},
): TrustedDevice {
  return {
    descriptor: descriptor(deviceId, label, options.hostId ?? null),
    vaultAccess: options.vaultAccess ?? false,
    via: "pairing",
    addedSeq: options.addedSeq ?? 2,
    lastSignedSeq: 1,
  };
}

function trust(devices: TrustedDevice[]): TrustState {
  return {
    account: "account-1",
    genesisHash: "0".repeat(64),
    headSeq: 3,
    headHash: "1".repeat(64),
    devices: new Map(devices.map((device) => [device.descriptor.deviceId, device])),
    everSeen: new Set(devices.map((device) => device.descriptor.deviceId)),
    recovery: {},
  };
}

function snapshot(
  state: AccountState,
  options: {
    readonly devices?: TrustedDevice[];
    readonly disabledReason?: AccountSnapshot["disabledReason"];
    readonly deviceId?: string | null;
  } = {},
): AccountSnapshot {
  return {
    state,
    disabledReason: options.disabledReason ?? null,
    accountId: "account-1",
    email: "owner@example.com",
    deviceId: options.deviceId === undefined ? SELF : options.deviceId,
    deviceLabel: "Pixel",
    platform: "android",
    hostId: null,
    genesisHash: "0".repeat(64),
    head: { seq: 3, headHash: "1".repeat(64) },
    secretProtection: "os",
    trust: options.devices === undefined ? null : trust(options.devices),
    hosts: [],
    pendingDevices: [],
    withdrawals: [],
  };
}

function view(overrides: Partial<AccountViewInput> = {}) {
  return accountView({
    started: true,
    failure: null,
    snapshot: snapshot("signedOut"),
    relayAddress: "https://relay.example.com",
    sharing: { enabled: false, confirmed: false },
    ...overrides,
  });
}

describe("the account gate", () => {
  it("shows a starting state before the account client has an answer", () => {
    const model = view({ started: false, snapshot: null });
    expect(model.gate).toEqual({ kind: "starting" });
    expect(gateMessageKey(model.gate)).toBe("mobile.account.starting");
  });

  it("puts an unusable build before any account state", () => {
    const failures: StartupFailure[] = ["relay_not_configured", "keystore_unavailable", "document_rejected"];
    for (const failure of failures) {
      const model = view({ failure, snapshot: snapshot("trusted", { devices: [trusted(SELF, "Pixel")] }) });
      expect(model.gate).toEqual({ kind: "unusable", reason: failure });
      // Nothing may be offered while the client cannot exist.
      expect(model.sharing.available).toBe(false);
    }
  });

  it("maps each account state to one gate", () => {
    const cases: [AccountState, string][] = [
      ["signedOut", "signIn"],
      ["genesisPending", "createOnDesktop"],
      ["pendingPairing", "waitingForDesktop"],
      ["trusted", "ready"],
      ["recoveryReview", "recoveryReview"],
      ["removed", "removed"],
      ["disabled", "blocked"],
    ];
    for (const [state, kind] of cases) {
      expect(view({ snapshot: snapshot(state) }).gate.kind).toBe(kind);
    }
  });

  it("names the disabled reason so the screen can explain it", () => {
    const model = view({ snapshot: snapshot("disabled", { disabledReason: "ledger_fork" }) });
    expect(model.gate).toEqual({ kind: "blocked", reason: "ledger_fork" });
  });
});

describe("control authorization", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function phone() {
    const issue = () => ({ code: "001234", expiresAt: new Date(Date.now() + 10_000).toISOString() });
    const service = {
      createControlCode: vi.fn(async () => issue()),
      refreshControlAuthorization: vi.fn(async (): Promise<void> => {}),
    };
    let current: ControlCodeView = { kind: "idle" };
    const codes = new ControlCodes(service, (value) => { current = value; });
    codes.setActive(true);
    const change = (state: AccountState) => {
      const next = snapshot(state);
      codes.update(next);
      return view({ snapshot: next });
    };
    return { service, codes, issue, change, display: () => current };
  }

  it("shows the signed-in phone's code once and enters Home only on verified trust", async () => {
    const { change, service, display, issue } = phone();
    expect(change("signedOut").gate.kind).toBe("signIn");
    const pending = change("pendingPairing");
    expect(pending.gate.kind).toBe("waitingForDesktop");
    expect(pending.sharing.available).toBe(false);
    expect(pending.ownFingerprint).toBe("k3m9-x2pq-7tvd");
    change("pendingPairing");
    await vi.advanceTimersByTimeAsync(0);
    expect(display()).toEqual({ kind: "showing", ...issue() });
    expect(service.createControlCode).toHaveBeenCalledTimes(1);
    let model = pending;
    service.refreshControlAuthorization.mockImplementationOnce(async () => { model = change("trusted"); });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(model.gate.kind).toBe("ready");
    expect(model.sharing.enabled).toBe(false);
    expect(display()).toEqual({ kind: "idle" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("expires even during a slow single-flight poll, then supports manual retry", async () => {
    const { change, service, display, codes } = phone();
    let finish!: () => void;
    service.refreshControlAuthorization.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    change("pendingPairing");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(service.refreshControlAuthorization).toHaveBeenCalledTimes(1);
    expect(display()).toEqual({ kind: "expired" });
    finish();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(vi.getTimerCount()).toBe(0);
    service.createControlCode.mockRejectedValueOnce(new Error("offline"));
    await codes.generate();
    expect(display()).toEqual({ kind: "failed" });
    await codes.generate();
    expect(display().kind).toBe("showing");
    change("signedOut");
    expect(display()).toEqual({ kind: "idle" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores stale account responses and rechecks trust before issuing a code on resume", async () => {
    const { change, codes, service, display, issue } = phone();
    let finish!: (result: ReturnType<typeof issue>) => void;
    service.createControlCode.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    change("pendingPairing");
    const other = { ...snapshot("pendingPairing"), accountId: "other" };
    codes.update(other);
    finish({ ...issue(), code: "999999" });
    await vi.advanceTimersByTimeAsync(0);
    expect(display()).toEqual({ kind: "showing", ...issue() });
    codes.setActive(false);
    expect(display()).toEqual({ kind: "idle" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(service.refreshControlAuthorization).not.toHaveBeenCalled();
    service.refreshControlAuthorization.mockImplementationOnce(async () => codes.update({ ...other, state: "trusted" }));
    codes.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(service.createControlCode).toHaveBeenCalledTimes(2);
    expect(display()).toEqual({ kind: "idle" });
  });

  it("only generates on demand in trusted settings and clears on blur", async () => {
    const { change, codes, display, service } = phone();
    expect(change("trusted").gate.kind).toBe("ready");
    expect(service.createControlCode).not.toHaveBeenCalled();
    await codes.generate();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(display().kind).toBe("showing");
    expect(service.refreshControlAuthorization).not.toHaveBeenCalled();
    codes.leaveSettings();
    expect(display()).toEqual({ kind: "idle" });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("A-13, the account's devices", () => {
  const model = view({
    snapshot: snapshot("trusted", {
      devices: [
        trusted(HOST, "MacBook-Work", { hostId: HOST, vaultAccess: true, addedSeq: 1 }),
        trusted(SELF, "Pixel", { addedSeq: 2 }),
      ],
    }),
  });

  it("puts this device first and describes the others", () => {
    expect(model.devices.map((row) => [row.label, row.isSelf, row.host, row.vaultAccess])).toEqual([
      ["Pixel", true, false, false],
      ["MacBook-Work", false, true, true],
    ]);
  });

  it("gives every row the short fingerprint the two ends compare out loud", () => {
    expect(model.devices[0]?.fingerprint).toBe("k3m9-x2pq-7tvd");
  });

  it("keeps the address read-only and reports the signed-in identity", () => {
    expect(model.relayAddress).toBe("https://relay.example.com");
    expect(model.email).toBe("owner@example.com");
  });
});

describe("the sharing switch", () => {
  it("follows the selected desktop's sharing changes without treating stale presence as online", () => {
    const host = { deviceId: HOST, hostId: "host_primary", label: "MacBook", online: true };
    const account = { ...snapshot("trusted"), hosts: [host] };
    const sharing = { enabled: true, confirmed: true };
    const rows = (enabled: boolean, online = true) => view({
      sharing,
      snapshot: {
        ...account,
        hosts: [{ ...host, online }],
        devicePresence: new Map([
          [SELF, { online: true, sharing: true }],
          [HOST, { online: true, sharing: enabled }],
        ]),
      },
    }).hosts;

    const offline = { ...host, online: false };
    expect(view({ snapshot: account }).hosts).toEqual([]);
    expect(view({ snapshot: account, sharing }).hosts).toEqual([offline]);
    expect(rows(true)).toEqual([host]);
    expect(rows(false)).toEqual([offline]);
    expect(rows(true)).toEqual([host]);
    expect(rows(true, false)).toEqual([offline]);
  });
  it("is only usable once this device is trusted", () => {
    expect(view({ snapshot: snapshot("pendingPairing") }).sharing.available).toBe(false);
    expect(view({ snapshot: snapshot("trusted", { devices: [trusted(SELF, "Pixel")] }) }).sharing.available).toBe(true);
  });

  it("asks for the first confirmation exactly once", () => {
    const trustedSnapshot = snapshot("trusted", { devices: [trusted(SELF, "Pixel")] });
    expect(view({ snapshot: trustedSnapshot, sharing: { enabled: true, confirmed: false } }).sharing).toEqual({
      enabled: true,
      needsConfirmation: true,
      available: true,
    });
    expect(view({ snapshot: trustedSnapshot, sharing: { enabled: true, confirmed: true } }).sharing).toEqual({
      enabled: true,
      needsConfirmation: false,
      available: true,
    });
  });
});
