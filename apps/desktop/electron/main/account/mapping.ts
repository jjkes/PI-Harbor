/*
 * Pure mapping from the relay client's `AccountSnapshot` to the renderer-facing
 * `AccountState` (detailed design §5.4, §7.2).
 *
 * No Electron, no I/O, no relay-client runtime import: the controller passes a
 * snapshot, the build-time relay facts and the secret-protector kind, and this
 * module returns the desensitised state. A field the account client cannot
 * answer honestly is reported as empty or unknown instead of being invented —
 * `AccountState` never carries a token, a private key, a pairing code or a
 * recovery key because nothing here reads one.
 */
import {
  type AccountDeviceView,
  type AccountDisabledReason,
  type AccountRecoveryView,
  type AccountSharingView,
  type AccountState,
  type AccountTrust,
  type AccountVaultSyncView,
  deviceFingerprint,
} from "@pi-harbor/shared";
import type { ConnectionPath } from "@pi-harbor/shared/relay";

/* The relay client's shape, restated structurally. */

/** The seven service states (detailed design §3.13). */
export type ServiceAccountState =
  | "signedOut"
  | "genesisPending"
  | "pendingPairing"
  | "trusted"
  | "recoveryReview"
  | "disabled"
  | "removed";

/** Why the service disables an account; `unsigned_self` never reaches a snapshot. */
export type ServiceDisabledReason = "genesis_changed" | "ledger_invalid" | "ledger_fork";

/** The parts of a trusted device this mapping reads. */
export interface SnapshotDevice {
  readonly descriptor: {
    readonly deviceId: string;
    readonly label: string;
    readonly platform: string;
    readonly createdAt: string;
  };
  readonly vaultAccess: boolean;
  readonly via: "genesis" | "pairing" | "recovery";
  readonly lastSignedSeq: number;
}

/** The parts of the folded trust state this mapping reads. */
export interface SnapshotTrust {
  readonly devices: ReadonlyMap<string, SnapshotDevice>;
  readonly recovery: {
    readonly active?: unknown;
    readonly pending?: { readonly relayAppendedAt: string } | undefined;
  };
}

/** The parts of `AccountSnapshot` this mapping reads (detailed design §3.13). */
export interface AccountSnapshotLike {
  readonly state: ServiceAccountState;
  readonly disabledReason: ServiceDisabledReason | null;
  readonly email: string | null;
  readonly deviceId: string | null;
  readonly deviceLabel: string | null;
  readonly platform: string | null;
  readonly secretProtection: "os" | "fallback";
  readonly trust: SnapshotTrust | null;
}

/** What the build fixed about the relay (multi-platform design §1.4). */
export interface RelayFacts {
  readonly relayOrigin: string | null;
  readonly displayName: string | null;
}

export interface AccountStateInput {
  /** Null before the service has loaded anything; renders as signed out. */
  readonly snapshot: AccountSnapshotLike | null;
  readonly relay: RelayFacts;
  /**
   * `null` while nothing has probed the relay: the client has no presence or
   * liveness channel yet, so reachability stays unknown rather than assumed.
   */
  readonly reachable: boolean | null;
  /** The protector the controller chose; overridden by a loaded snapshot. */
  readonly secretProtection: "os" | "fallback";
  /**
   * How each device is reached right now (detailed design §2.8), by device id.
   * Absent or empty means "not known": a row then carries no path at all,
   * because the UI must never claim a route it was not told about.
   *
   * The field is `devicePaths`, not a bare `paths`: the composer
   * source-contract test rejects that field name anywhere under
   * `electron/main`, because composer file imports must go through a one-shot
   * capability token, never a path list.
   */
  readonly devicePaths?: ReadonlyMap<string, ConnectionPath>;
}

const TRUST_BY_STATE: Readonly<Record<ServiceAccountState, AccountTrust>> = {
  signedOut: "signedOut",
  genesisPending: "genesisPending",
  pendingPairing: "pendingPairing",
  trusted: "trusted",
  recoveryReview: "recoveryReview",
  disabled: "disabled",
  removed: "removed",
};

/**
 * Sharing is not implemented by the account client yet, so the view is the
 * least permissive one: off, ask, local approval only. Main never persists a
 * policy it cannot enforce.
 */
const SHARING_OFF: AccountSharingView = {
  enabled: false,
  status: "off",
  ceiling: "ask",
  localApprovalOnly: true,
  availableHosts: 0,
  inboundQueued: 0,
  inboundRunning: 0,
};

/** Account vault sync (detailed design §6) is not implemented either. */
const VAULT_SYNC_OFF: AccountVaultSyncView = {
  enabled: false,
  backend: null,
  conflicts: 0,
  rollback: false,
  fork: false,
  rotationPending: false,
  authRequired: false,
};

/** Map one snapshot to the renderer's `AccountState`. */
export function toAccountState(input: AccountStateInput): AccountState {
  const { snapshot, relay } = input;
  const state = snapshot?.state ?? "signedOut";
  const selfDeviceId = snapshot?.deviceId ?? null;
  const disabledReason = toDisabledReason(state, snapshot?.disabledReason ?? null);
  const self =
    snapshot === null || selfDeviceId === null
      ? undefined
      : {
          deviceId: selfDeviceId,
          fingerprint: deviceFingerprint(selfDeviceId),
          label: snapshot.deviceLabel ?? snapshot.platform ?? "",
          platform: snapshot.platform ?? "",
        };
  return {
    relay: {
      configured: relay.relayOrigin !== null,
      origin: relay.relayOrigin,
      displayName: relay.displayName,
      reachable: input.reachable,
    },
    email: snapshot?.email ?? null,
    trust: TRUST_BY_STATE[state],
    ...(disabledReason === undefined ? {} : { disabledReason }),
    ...(self === undefined ? {} : { self }),
    secretProtection: snapshot?.secretProtection ?? input.secretProtection,
    devices: toDevices(snapshot?.trust ?? null, selfDeviceId, input.devicePaths),
    // Pairing, recovery review, sharing and vault sync belong to parts of the
    // account client that do not exist yet (§3.13); their IPC actions reject as
    // unsupported, so the view reports them empty instead of faking progress.
    pendingDevices: [],
    pairing: {},
    sharing: SHARING_OFF,
    removals: [],
    undeliveredWithdrawals: [],
    recovery: toRecovery(snapshot?.trust ?? null),
    vaultSync: VAULT_SYNC_OFF,
    alerts: [],
  };
}

/** Trusted devices, self first, then online, then by label (`§7.2`). */
export function toDevices(
  trust: SnapshotTrust | null,
  selfDeviceId: string | null,
  paths?: ReadonlyMap<string, ConnectionPath>,
): AccountDeviceView[] {
  if (trust === null) return [];
  const devices: AccountDeviceView[] = [];
  for (const [deviceId, device] of trust.devices) {
    // Presence (detailed design §2.8) is not implemented, and sharing is off;
    // both flags report the conservative value.
    const online = false;
    const path = devicePath(deviceId, online, paths);
    devices.push({
      deviceId,
      fingerprint: deviceFingerprint(deviceId),
      label: device.descriptor.label,
      platform: device.descriptor.platform,
      joinedAt: device.descriptor.createdAt,
      via: device.via,
      isSelf: deviceId === selfDeviceId,
      online,
      sharing: false,
      // A path is only reported for a device this host can reach: an offline
      // row keeps no route, however the last connection went.
      ...(path === undefined ? {} : { path }),
      vaultAccess: device.vaultAccess,
      // `lastSignedSeq` is a sequence number, not a timestamp: a verifiable
      // `lastSignedAt` cannot be derived from the snapshot, so it is omitted.
    });
  }
  return devices.sort(compareDevices);
}

/**
 * The route to a device, or `undefined` when there is nothing honest to say:
 * an offline device has no route, and a reachable one without an entry in the
 * port's map has not been observed yet.
 */
function devicePath(
  deviceId: string,
  online: boolean,
  paths: ReadonlyMap<string, ConnectionPath> | undefined,
): ConnectionPath | undefined {
  if (!online) return undefined;
  return paths?.get(deviceId);
}

function compareDevices(left: AccountDeviceView, right: AccountDeviceView): number {
  if (left.isSelf !== right.isSelf) return left.isSelf ? -1 : 1;
  if (left.online !== right.online) return left.online ? -1 : 1;
  return left.label.localeCompare(right.label) || left.deviceId.localeCompare(right.deviceId);
}

function toDisabledReason(
  state: ServiceAccountState,
  reason: ServiceDisabledReason | null,
): AccountDisabledReason | undefined {
  if (state !== "disabled" || reason === null) return undefined;
  switch (reason) {
    case "genesis_changed":
      return "genesis_changed";
    case "ledger_invalid":
      return "ledger_invalid";
    case "ledger_fork":
      return "ledger_fork";
  }
}

/**
 * The recovery key in force, as far as the folded chain shows it. The waiting
 * period, `effectiveAt` and `initiatedBy` belong to the recovery implementation
 * (§3.9), which this client does not have, so they stay absent.
 */
function toRecovery(trust: SnapshotTrust | null): AccountRecoveryView {
  if (trust === null) return { state: "unset" };
  if (trust.recovery.pending !== undefined) return { state: "pending" };
  if (trust.recovery.active !== undefined) return { state: "active" };
  return { state: "unset" };
}
