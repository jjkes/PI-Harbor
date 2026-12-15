import type { AccountSnapshot, AccountState, DisabledReason } from "@pi-harbor/relay-client/account";
import { fingerprintOf } from "@pi-harbor/relay-client/protocol";

/*
 * What the phone shows, derived from the account client's state (android app
 * design §7.1, A-01 … A-14; pairing design 2026-12-15 §3).
 *
 * Everything here is pure: the account snapshot, the startup outcome and the
 * sharing switch go in; a screen model comes out. The screens then only pick
 * components, which is what lets this file be tested in Node against the real
 * `AccountSnapshot` type instead of a rendering runtime.
 *
 * Two rules are worth stating:
 *
 * 1. The navigation shell is always mounted (pairing design §3), so a gate no
 *    longer decides what can render at all. It still decides which account
 *    requirement a destination has to explain.
 * 2. The device directory is the account's verified ledger projection, never
 *    the list of connectable Hosts. A device that is not a Host, a device that
 *    cannot be reached and a device that has not answered yet are three
 *    different rows; mixing them is how "no computer" ends up meaning
 *    "no sessions".
 */

/** Why the account client could not start at all (design §1.4, §3.4). */
export type StartupFailure = "relay_not_configured" | "keystore_unavailable" | "document_rejected";

/** Only fresh presence decides online or offline; absence is `unknown` (§3). */
export type DeviceStatus = "unknown" | "online" | "offline";

/** One device of the account, as the Devices destination lists it (§3, §4.4). */
export type DeviceRow = {
  readonly deviceId: string;
  readonly label: string;
  readonly platform: string;
  /** The short form both ends compare out loud (§4.3). */
  readonly fingerprint: string;
  readonly isSelf: boolean;
  /** A Host can be connected to; the phone never is one (§5.1). */
  readonly host: boolean;
  readonly vaultAccess: boolean;
  readonly status: DeviceStatus;
};

/** One connectable Host (§5.1). Not the same list as `devices`. */
export type HostRow = {
  readonly deviceId: string;
  readonly hostId: string;
  readonly label: string;
  readonly online: boolean;
};

/** The A-13 switch (§4.4). */
export type SharingView = {
  readonly enabled: boolean;
  /** Turning it on for the first time asks once; the screen owns that dialog. */
  readonly needsConfirmation: boolean;
  /** Only a trusted device has anything to share; elsewhere the row is disabled. */
  readonly available: boolean;
};

export type AccountGate =
  | { readonly kind: "starting" }
  | { readonly kind: "unusable"; readonly reason: StartupFailure }
  | { readonly kind: "signIn" }
  /** The account has no trust chain yet: it must be opened on a computer (§4.2). */
  | { readonly kind: "createOnDesktop" }
  | { readonly kind: "waitingForDesktop" }
  | { readonly kind: "ready" }
  /** Joined with a recovery key and not reviewed yet; only Desktop offers that flow. */
  | { readonly kind: "recoveryReview" }
  /** This device was removed from the account (§4.5). */
  | { readonly kind: "removed" }
  | { readonly kind: "blocked"; readonly reason: DisabledReason };

export type AccountView = {
  readonly gate: AccountGate;
  readonly accountState: AccountState | null;
  /** True once an account identity exists on this phone, whatever its state. */
  readonly signedIn: boolean;
  readonly email: string | null;
  /** The read-only address or alias this build was compiled with (§1.1). */
  readonly relayAddress: string | null;
  readonly ownFingerprint: string | null;
  /** This phone's account device id; a turn's `origin` is compared with it (§6.1). */
  readonly ownDeviceId: string | null;
  readonly deviceLabel: string | null;
  /** The verified ledger projection plus this phone, deduplicated by device id. */
  readonly devices: readonly DeviceRow[];
  readonly hosts: readonly HostRow[];
  readonly sharing: SharingView;
};

export type AccountViewInput = {
  /** True once `service.start()` resolved; before that nothing is known. */
  readonly started: boolean;
  readonly failure: StartupFailure | null;
  readonly snapshot: AccountSnapshot | null;
  readonly relayAddress: string | null;
  readonly sharing: { readonly enabled: boolean; readonly confirmed: boolean };
};

/**
 * `fingerprintOf` throws for anything that is not a deviceId, and a screen must
 * not fail because one row is malformed: an unreadable id shows as `null` and the
 * row still names the device.
 */
function fingerprintOrNull(deviceId: string | null): string | null {
  if (deviceId === null) return null;
  try {
    return fingerprintOf(deviceId);
  } catch {
    return null;
  }
}

function gateFor(state: AccountState, input: AccountViewInput): AccountGate {
  switch (state) {
    case "signedOut":
      return { kind: "signIn" };
    case "genesisPending":
      return { kind: "createOnDesktop" };
    case "pendingPairing":
      return { kind: "waitingForDesktop" };
    case "trusted":
      return { kind: "ready" };
    case "recoveryReview":
      return { kind: "recoveryReview" };
    case "removed":
      return { kind: "removed" };
    case "disabled":
      return { kind: "blocked", reason: input.snapshot?.disabledReason ?? "ledger_invalid" };
  }
}

/** §3: without a fresh presence report a device is `unknown`, never “offline”. */
function statusOf(snapshot: AccountSnapshot, deviceId: string): DeviceStatus {
  const presence = snapshot.devicePresence?.get(deviceId);
  if (presence === undefined) return "unknown";
  return presence.online ? "online" : "offline";
}

/**
 * The device directory (pairing design §3): the verified ledger projection of
 * joined devices, plus this phone from its local identity when the ledger does
 * not carry it yet, deduplicated by device id. Relay-reported pending sign-ins
 * (`pendingDevices`) are deliberately absent: an untrusted phone never sees
 * another pending device, and no key, vault content, project, path or session
 * count is projected here.
 */
function deviceRows(snapshot: AccountSnapshot | null): DeviceRow[] {
  if (snapshot === null || snapshot.state === "signedOut") return [];
  const trust = snapshot.trust;
  const rows = new Map<string, DeviceRow>();
  if (trust !== null && trust !== undefined) {
    for (const [deviceId, device] of trust.devices) {
      rows.set(deviceId, {
        deviceId,
        label: device.descriptor.label,
        platform: device.descriptor.platform,
        fingerprint: fingerprintOrNull(deviceId) ?? "",
        isSelf: snapshot.deviceId === deviceId,
        host: device.descriptor.hostId !== null,
        vaultAccess: device.vaultAccess,
        status: statusOf(snapshot, deviceId),
      });
    }
  }
  const self = snapshot.deviceId;
  if (self !== null && !rows.has(self)) {
    rows.set(self, {
      deviceId: self,
      label: snapshot.deviceLabel ?? "",
      platform: snapshot.platform ?? "android",
      fingerprint: fingerprintOrNull(self) ?? "",
      isSelf: true,
      // The phone is created `controlOnly`, so it is never a Host (§4.1).
      host: snapshot.hostId !== null,
      vaultAccess: false,
      status: statusOf(snapshot, self),
    });
  }
  // The device in the user's hand first, then oldest first: the list only ever
  // grows by joining, so `addedSeq` is the account's own history. A row that is
  // not on the ledger yet has no history and goes last.
  return [...rows.values()].sort((left, right) => {
    if (left.isSelf !== right.isSelf) return left.isSelf ? -1 : 1;
    const leftSeq = trust?.devices.get(left.deviceId)?.addedSeq ?? Number.MAX_SAFE_INTEGER;
    const rightSeq = trust?.devices.get(right.deviceId)?.addedSeq ?? Number.MAX_SAFE_INTEGER;
    return leftSeq - rightSeq;
  });
}

/**
 * The screen model. `failure` wins over everything: without a relay or a
 * keystore there is no account client to ask, so no state can be trusted.
 */
export function accountView(input: AccountViewInput): AccountView {
  const snapshot = input.snapshot;
  const gate: AccountGate = input.failure !== null
    ? { kind: "unusable", reason: input.failure }
    : !input.started || snapshot === null
      ? { kind: "starting" }
      : gateFor(snapshot.state, input);
  const signedIn = gate.kind !== "starting" && gate.kind !== "unusable" && gate.kind !== "signIn";

  return {
    gate,
    accountState: snapshot?.state ?? null,
    signedIn,
    email: snapshot?.email ?? null,
    relayAddress: input.relayAddress,
    ownFingerprint: fingerprintOrNull(snapshot?.deviceId ?? null),
    ownDeviceId: snapshot?.deviceId ?? null,
    deviceLabel: snapshot?.deviceLabel ?? null,
    devices: deviceRows(snapshot),
    // Connectable Hosts stay a separate list: sharing off, an unauthorized
    // controller and an offline Host are not “no devices” (§3).
    hosts: (gate.kind === "ready" && input.sharing.enabled ? snapshot?.hosts ?? [] : []).map((host) => ({
      deviceId: host.deviceId,
      hostId: host.hostId,
      label: host.label,
      online: host.online && snapshot?.devicePresence?.get(host.deviceId)?.sharing === true,
    })),
    sharing: {
      enabled: input.sharing.enabled,
      needsConfirmation: !input.sharing.confirmed,
      available: gate.kind === "ready",
    },
  };
}

/**
 * Which copy key a gate shows. Kept next to the gate so a new state cannot be
 * added without answering what the user reads.
 */
export function gateMessageKey(gate: AccountGate): string | null {
  switch (gate.kind) {
    case "starting":
      return "mobile.account.starting";
    case "unusable":
      switch (gate.reason) {
        case "relay_not_configured":
          return "mobile.relayNotConfigured";
        case "keystore_unavailable":
          return "mobile.account.keystoreUnavailable";
        case "document_rejected":
          return "mobile.account.signedOutAgain";
      }
      return null;
    case "signIn":
      return "mobile.account.signIn";
    case "createOnDesktop":
      return "mobile.account.createOnDesktop";
    case "waitingForDesktop":
      return "settings.account.controlCode.waiting";
    case "ready":
      return null;
    case "recoveryReview":
      return "mobile.account.recoveryReview";
    case "removed":
      return "mobile.account.removed";
    case "blocked":
      return "mobile.account.blocked";
  }
}

/**
 * Whether ordinary discovery and pairing may run (pairing design §3): a
 * removed, blocked or unreviewed account suppresses both and explains the
 * Desktop step instead.
 */
export function allowsPairing(gate: AccountGate): boolean {
  return gate.kind === "waitingForDesktop" || gate.kind === "ready";
}
