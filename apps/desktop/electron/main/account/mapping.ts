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
  type AccountAlert,
  type AccountDeviceView,
  ACCOUNT_DIRECTED_PHASES,
  type AccountCapabilities,
  type AccountDirectedPhase,
  type AccountDirectedRequest,
  type AccountDirectedResult,
  type AccountDisabledReason,
  type AccountPairingView,
  type AccountPendingDeviceView,
  type AccountRecoveryView,
  type AccountSharingView,
  type AccountState,
  type AccountTrust,
  type AccountVaultSyncView,
  deviceFingerprint,
} from "@pi-harbor/shared";
import type { ConnectionPath } from "@pi-harbor/shared/relay";
import type { DefaultAccountService } from "@pi-harbor/relay-client/account";
import { RECOVERY_PENDING_MS } from "@pi-harbor/relay-client/protocol";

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
    /** Set on a Host device; `null` on a device that is not a Host (§3.3). */
    readonly hostId?: string | null;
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
    /** The entry that started the wait, and the device that signed it (§3.9). */
    readonly pending?:
      | { readonly relayAppendedAt: string; readonly signer?: string | undefined }
      | undefined;
  };
}

/** One relay-reported pending row; unsigned, display only (§2.4). */
export interface SnapshotPendingDevice {
  readonly deviceId: string;
  readonly label: string;
  readonly platform: string;
  readonly createdAt: string;
  readonly lastSeenAt: string | null;
}

/** One pending withdrawal as persisted by the relay client (§3.12). */
export interface SnapshotWithdrawal {
  readonly targetDeviceId: string;
  readonly createdAt: string;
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
  readonly authorizedControllerIds?: readonly string[];
  readonly sharingEnabled?: boolean;
  readonly relayHostReady?: boolean;
  readonly devicePresence?: ReadonlyMap<string, { readonly online: boolean; readonly sharing: boolean }>;
  /** Relay-reported rows still waiting to join (§2.4); absent on older producers. */
  readonly pendingDevices?: readonly SnapshotPendingDevice[];
  /** Withdrawals still waiting for their matching `bye.ack` (§3.12). */
  readonly withdrawals?: readonly SnapshotWithdrawal[];
}

/** What the build fixed about the relay (multi-platform design §1.4). */
export interface RelayFacts {
  readonly relayOrigin: string | null;
  readonly displayName: string | null;
}
/**
 * The parts of `PairingSnapshot` this mapping reads (detailed design §3.8).
 * `join` exists once the creator verified `mac1`, which is exactly when there is
 * a fingerprint to compare (P-06).
 */
export interface PairingSnapshotLike {
  readonly role: "creator" | "joiner";
  readonly pairingId: string;
  readonly state: "created" | "joined" | "confirming" | "waitingAccept" | "accepted" | "cancelled" | "expired";
  readonly expiresAt: string;
  readonly join?: {
    readonly descriptor: {
      readonly label: string;
      readonly platform: string;
      readonly wrapPub?: string | null;
    };
    readonly fingerprint: string;
  };
}

export type SharingPolicy = Pick<AccountSharingView, "ceiling" | "localApprovalOnly">;
export const DEFAULT_SHARING_POLICY: SharingPolicy = Object.freeze({ ceiling: "ask", localApprovalOnly: false });

export interface AccountStateInput {
  /** Null before the service has loaded anything; renders as signed out. */
  readonly snapshot: AccountSnapshotLike | null;
  readonly relay: RelayFacts;
  /** The current link observation; null before a handshake or after sign-out. */
  readonly reachable: boolean | null;
  /** A reachable relay alone cannot serve requests without a local Agent Host. */
  readonly bridgeAvailable?: boolean;
  readonly sharingPolicy?: SharingPolicy | undefined;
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
  /**
   * The pairing mailbox this process holds, if any. The code is not part of it:
   * `pairingCreate` answers that once and it is never stored here (§3.8).
   */
  readonly pairing?: PairingSnapshotLike | null;
  /**
   * The last `configSync.getState` answer Main read (detailed design §6.8,
   * §7.2). Absent or null means the sync state is unknown; the vault-sync view
   * then falls back to the off state instead of guessing.
   */
  readonly vaultSync?: VaultSyncStateLike | null;
  /** Notice ids the user already dismissed on this device (`dismissAlert`). */
  readonly dismissedAlerts?: ReadonlySet<string>;
}

/**
 * The parts of `configSync.getState` the vault-sync view reads (detailed design
 * §6.8). Structural, so the mapping stays pure and testable without host-core.
 */
export interface VaultSyncStateLike {
  readonly paused?: boolean;
  readonly lastSuccessAt?: string;
  readonly pendingApprovals?: readonly { readonly reason?: string }[];
  readonly backend?: "s3" | "account" | null;
  readonly account?: VaultSyncAccountLike | null;
}

/** The account half of the sync state; optional fields only appear when host-core set them. */
export interface VaultSyncAccountLike {
  readonly vaultId?: string;
  readonly authRequired?: boolean;
  readonly rotation?: unknown;
  readonly rollback?: unknown;
  readonly fork?: unknown;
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

/** Advertising this Host does not establish a RACP channel or change its policy. */
const SHARING_OFF: AccountSharingView = {
  enabled: false,
  status: "off",
  ...DEFAULT_SHARING_POLICY,
  availableHosts: 0,
  // The Agent Host does not report per-origin inbound queue counts to Main yet
  // (§4.10, §7.2), so the confirmation copy stays at 0 instead of counting
  // turns across processes.
  inboundQueued: 0,
  inboundRunning: 0,
};
/** The vault-sync view when the sync state is unknown: off, with nothing claimed. */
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
  const hostOnline = relay.relayOrigin !== null && input.reachable === true &&
    snapshot?.relayHostReady === true && input.bridgeAvailable === true;
  const self =
    snapshot === null || selfDeviceId === null
      ? undefined
      : {
          deviceId: selfDeviceId,
          fingerprint: deviceFingerprint(selfDeviceId),
          label: snapshot.deviceLabel ?? snapshot.platform ?? "",
          platform: snapshot.platform ?? "",
          // Only a non-empty ledger Host id makes this device a Host; a pending
          // device has no ledger row, so the role stays unknown (§3.3).
          ...(hostRole(snapshot?.trust?.devices.get(selfDeviceId)) ? { isHost: true } : {}),
        };
  return {
    relay: {
      configured: relay.relayOrigin !== null,
      origin: relay.relayOrigin,
      displayName: relay.displayName,
      reachable: input.reachable,
    },
    // The relay client remembers the last email across sign-out. It is not an active login.
    email: state === "signedOut" ? null : snapshot?.email ?? null,
    trust: TRUST_BY_STATE[state],
    ...(disabledReason === undefined ? {} : { disabledReason }),
    ...(self === undefined ? {} : { self }),
    secretProtection: snapshot?.secretProtection ?? input.secretProtection,
    devices: toDevices(snapshot?.trust ?? null, selfDeviceId, input.devicePaths, snapshot?.devicePresence),
    pendingDevices: toPendingDevices(state, snapshot?.pendingDevices),
    ...(state === "trusted" && snapshot?.authorizedControllerIds !== undefined
      ? { authorizedControllerIds: [...snapshot.authorizedControllerIds] }
      : {}),
    pairing: toPairingView(
      input.pairing,
      selfDeviceId !== null && snapshot?.trust?.devices.get(selfDeviceId)?.vaultAccess === true,
    ),
    sharing: {
      ...SHARING_OFF,
      ...(state === "trusted" ? input.sharingPolicy : undefined),
      ...(state === "trusted" && snapshot?.sharingEnabled === true
        ? { enabled: true, status: hostOnline ? "online" as const : "offline" as const }
        : undefined),
      ...(state === "trusted" ? { availableHosts: availableHosts(snapshot, selfDeviceId) } : undefined),
    },
    // Removal receipts need `removalStatus` (§3.7), which the ledger client does
    // not compute yet; reporting acks that were never verified would be worse
    // than an empty list.
    removals: [],
    undeliveredWithdrawals: toUndeliveredWithdrawals(snapshot?.trust ?? null, snapshot?.withdrawals),
    recovery: toRecovery(snapshot?.trust ?? null, state),
    vaultSync: toVaultSync(input.vaultSync ?? null),
    alerts: toVisibleAlerts(state, snapshot?.trust ?? null, selfDeviceId, input.dismissedAlerts),
  };
}

/** Trusted devices, self first, then online, then by label (`§7.2`). */
export function toDevices(
  trust: SnapshotTrust | null,
  selfDeviceId: string | null,
  paths?: ReadonlyMap<string, ConnectionPath>,
  presence?: AccountSnapshotLike["devicePresence"],
): AccountDeviceView[] {
  if (trust === null) return [];
  const devices: AccountDeviceView[] = [];
  for (const [deviceId, device] of trust.devices) {
    const hint = presence?.get(deviceId);
    const online = hint?.online === true;
    const path = deviceId === selfDeviceId ? undefined : devicePath(deviceId, online, paths);
    devices.push({
      deviceId,
      fingerprint: deviceFingerprint(deviceId),
      label: device.descriptor.label,
      platform: device.descriptor.platform,
      joinedAt: device.descriptor.createdAt,
      via: device.via,
      isSelf: deviceId === selfDeviceId,
      online,
      sharing: online && hint?.sharing === true,
      // A path is only reported for a device this host can reach: an offline
      // row keeps no route, however the last connection went.
      ...(path === undefined ? {} : { path }),
      vaultAccess: device.vaultAccess,
      // The ledger's own Host id decides the role; the platform never does
      // (§3.3). The key is omitted for a non-Host, so an absent value reads as
      // "not a Host" and a row that is not one keeps its previous shape.
      ...(hostRole(device) ? { isHost: true } : {}),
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
 * The pairing dialogs' view of the one mailbox this device holds (§3.8):
 * `outgoing` is the code the creator is showing (P-05), `incoming` the device it
 * has to confirm (P-06). A joiner has neither — P-04 renders from `trust` and
 * `self.fingerprint` — and an accepted mailbox is gone, because the device is on
 * the chain by then.
 */
function toPairingView(
  pairing: PairingSnapshotLike | null | undefined,
  selfHasVaultAccess: boolean,
): AccountPairingView {
  if (pairing === null || pairing === undefined || pairing.role !== "creator") return {};
  if (pairing.state === "accepted") return {};
  const view: AccountPairingView = {
    outgoing: {
      pairingId: pairing.pairingId,
      expiresAt: pairing.expiresAt,
      state:
        pairing.state === "expired"
          ? "expired"
          : pairing.state === "cancelled"
            ? "invalidated"
            : "open",
    },
  };
  // Only after `mac1` was verified is there a fingerprint the user can compare.
  if (pairing.state === "confirming" && pairing.join !== undefined) {
    view.incoming = {
      pairingId: pairing.pairingId,
      label: pairing.join.descriptor.label,
      platform: pairing.join.descriptor.platform,
      fingerprint: pairing.join.fingerprint,
      canGrantVault: selfHasVaultAccess && Boolean(pairing.join.descriptor.wrapPub?.trim()),
    };
  }
  return view;
}

/**
 * The recovery key in force, as the folded chain shows it (§3.9). A replacement
 * still inside its 72-hour wait reports when it takes effect and who started it,
 * so P-10 can say both instead of only "pending".
 */
function toRecovery(trust: SnapshotTrust | null, state: AccountTrust): AccountRecoveryView {
  // The review gate outranks the key itself: until the user confirms, this
  // device is not trusted and the dialog asks for the key again.
  const reviewNeedsKey = state === "recoveryReview";
  if (trust === null) return reviewNeedsKey ? { state: "unset", reviewNeedsKey } : { state: "unset" };
  const pending = trust.recovery.pending;
  if (pending !== undefined) {
    const signer = pending.signer;
    const initiatedBy =
      signer === undefined ? undefined : (trust.devices.get(signer)?.descriptor.label ?? signer);
    return {
      state: "pending",
      effectiveAt: new Date(Date.parse(pending.relayAppendedAt) + RECOVERY_PENDING_MS).toISOString(),
      ...(initiatedBy === undefined ? {} : { initiatedBy }),
      ...(reviewNeedsKey ? { reviewNeedsKey } : {}),
    };
  }
  if (trust.recovery.active !== undefined) {
    return reviewNeedsKey ? { state: "active", reviewNeedsKey } : { state: "active" };
  }
  return reviewNeedsKey ? { state: "unset", reviewNeedsKey } : { state: "unset" };
}

/**
 * Pending device rows (P-08, §2.4). The relay reports them and they are not on
 * the chain, so each row carries only what the user can recognise: the
 * fingerprint, the label the device gave itself, and the time the relay last
 * saw it sign in.
 */
function toPendingDevices(
  state: ServiceAccountState,
  rows: readonly SnapshotPendingDevice[] | undefined,
): AccountPendingDeviceView[] {
  if (state !== "trusted" || rows === undefined || rows.length === 0) return [];
  return rows
    .map((row) => ({
      deviceId: row.deviceId,
      fingerprint: deviceFingerprint(row.deviceId),
      label: row.label,
      platform: row.platform,
      seenAt: row.lastSeenAt ?? row.createdAt,
    }))
    .sort((left, right) => left.deviceId.localeCompare(right.deviceId));
}

/**
 * Withdrawals the target Host has not acknowledged yet (§3.12, P-18, P-20).
 * The label comes from the chain while the device is still on it; an unknown
 * target is named by its fingerprint so no row shows an opaque id.
 */
function toUndeliveredWithdrawals(
  trust: SnapshotTrust | null,
  withdrawals: readonly SnapshotWithdrawal[] | undefined,
): AccountState["undeliveredWithdrawals"] {
  if (withdrawals === undefined || withdrawals.length === 0) return [];
  return withdrawals
    .map((item) => ({
      hostDeviceId: item.targetDeviceId,
      label: trust?.devices.get(item.targetDeviceId)?.descriptor.label ??
        deviceFingerprint(item.targetDeviceId),
      since: item.createdAt,
    }))
    .sort((left, right) =>
      left.since.localeCompare(right.since) || left.hostDeviceId.localeCompare(right.hostDeviceId));
}

/**
 * Hosts on the chain that the link reports as online and sharing right now
 * (P-07). Presence is a hint, never a route: an unreachable or offline Host is
 * not counted.
 */
function availableHosts(snapshot: AccountSnapshotLike | null, selfDeviceId: string | null): number {
  const trust = snapshot?.trust;
  const presence = snapshot?.devicePresence;
  if (trust === undefined || trust === null || presence === undefined) return 0;
  let count = 0;
  for (const [deviceId, device] of trust.devices) {
    if (deviceId === selfDeviceId) continue;
    if (device.descriptor.hostId === null || device.descriptor.hostId === undefined) continue;
    const hint = presence.get(deviceId);
    if (hint?.online === true && hint.sharing === true) count += 1;
  }
  return count;
}

/**
 * Vault sync as `configSync.getState` reports it (P-12, §6.8, §7.2).
 *
 * Nothing is derived beyond what host-core said: an unknown state keeps the
 * off view, `conflicts` counts pending approvals that carry reason
 * `conflict`, and rollback, fork and rotationPending are the presence of the
 * account backend's own records. `enabled` is true only while the account
 * backend holds a vault and is not paused — pausing is how `setVaultSync
 * { enabled: false }` turns it off (§6.11).
 */
function toVaultSync(state: VaultSyncStateLike | null): AccountVaultSyncView {
  if (state === null) return { ...VAULT_SYNC_OFF };
  const account = state.account ?? null;
  const vaultId = typeof account?.vaultId === "string" ? account.vaultId : "";
  const backend = state.backend === "s3" || state.backend === "account" ? state.backend : null;
  const enabled = vaultId.length > 0 && state.paused !== true && backend !== "s3";
  const lastSyncedAt =
    typeof state.lastSuccessAt === "string" && state.lastSuccessAt.length > 0
      ? state.lastSuccessAt
      : undefined;
  const approvals = Array.isArray(state.pendingApprovals) ? state.pendingApprovals : [];
  const conflicts = approvals.filter((approval) => approval.reason === "conflict").length;
  return {
    enabled,
    backend,
    ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }),
    conflicts,
    rollback: account?.rollback !== undefined && account.rollback !== null,
    fork: account?.fork !== undefined && account.fork !== null,
    rotationPending: account?.rotation !== undefined && account.rotation !== null,
    authRequired: account?.authRequired === true,
  };
}

/** The notices not yet dismissed on this device (`dismissAlert`, §7.2). */
function toVisibleAlerts(
  state: ServiceAccountState,
  trust: SnapshotTrust | null,
  selfDeviceId: string | null,
  dismissed: ReadonlySet<string> | undefined,
): AccountAlert[] {
  const alerts = toAlerts(state, trust, selfDeviceId);
  if (dismissed === undefined || dismissed.size === 0) return alerts;
  return alerts.filter((alert) => !dismissed.has(alert.id));
}

/**
 * Security notices derivable from the state Main actually holds (P-19, §7.4).
 *
 * Only two kinds have an honest source today:
 * - `recovery_join`: another device on the chain joined with the recovery key
 *   (§3.9), and this device itself while its review is still owed.
 * - `recovery_pending`: a replacement key waiting out its 72-hour window.
 *
 * `device_removed` needs the removal receipts of §3.7 and `ledger_stale` needs
 * the per-route staleness check (`compareHead`); neither observation exists in
 * the snapshot, so neither alert is invented here.
 *
 * The join time is the device descriptor's own `createdAt`: a signed device
 * row carries no relay timestamp, and the snapshot does not expose the ledger
 * records' `relayAppendedAt`.
 */
function toAlerts(
  state: ServiceAccountState,
  trust: SnapshotTrust | null,
  selfDeviceId: string | null,
): AccountAlert[] {
  if (trust === null || (state !== "trusted" && state !== "recoveryReview")) return [];
  const alerts: AccountAlert[] = [];
  for (const [deviceId, device] of trust.devices) {
    if (device.via !== "recovery") continue;
    // This device's own recovery join is the review gate until it completes;
    // once trusted, its own row stops nagging it.
    if (deviceId === selfDeviceId && state !== "recoveryReview") continue;
    alerts.push({
      id: `recovery_join:${deviceId}`,
      at: device.descriptor.createdAt,
      kind: "recovery_join",
      deviceLabel: device.descriptor.label,
    });
  }
  const pending = trust.recovery.pending;
  if (pending !== undefined) {
    const signer = pending.signer;
    const label = signer === undefined ? undefined : (trust.devices.get(signer)?.descriptor.label ?? signer);
    alerts.push({
      id: "recovery_pending",
      at: new Date(Date.parse(pending.relayAppendedAt) + RECOVERY_PENDING_MS).toISOString(),
      kind: "recovery_pending",
      ...(label === undefined ? {} : { deviceLabel: label }),
    });
  }
  return alerts.sort((left, right) => right.at.localeCompare(left.at) || left.id.localeCompare(right.id));
}

/** The ledger's own Host id decides the role; the platform never does (§3.3). */
function hostRole(device: SnapshotDevice | undefined): boolean {
  const hostId = device?.descriptor.hostId;
  return typeof hostId === "string" && hostId.trim().length > 0;
}

/*
 * Directed pairing, strict password reset, controller revocation and
 * capability advertisement (design 2026-12-15 §4, §5, §6).
 *
 * Main executes nothing here: each operation is the account service's own
 * ordered operation, and this section only
 *   - narrows every answer to the projection the renderer may see, so no ledger
 *     record, account id, key or full trust crosses the bridge;
 *   - never logs, stores or echoes a code, a reset code or a password.
 *
 * The service declares all seven operations, so every call is type-checked
 * against it; an unconfigured build never reaches a service at all and answers
 * with the existing unavailable state instead.
 */

/** An unreadable answer; the renderer shows a failure instead of a partial list. */
function invalidReply(what: string): Error {
  return Object.assign(new Error(`invalid ${what} reply`), { errorCode: "INTERNAL" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isDeviceId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 32;
}

function isDirectedPhase(value: unknown): value is AccountDirectedPhase {
  return typeof value === "string" && (ACCOUNT_DIRECTED_PHASES as readonly string[]).includes(value);
}

/**
 * Only the six fields the renderer may see. A code, an account id, a key or a
 * trust record in the service's answer is dropped here, never forwarded.
 */
export function toDirectedRequest(raw: unknown): AccountDirectedRequest {
  if (!isRecord(raw)) throw invalidReply("directed request");
  const { id, hostDeviceId, controllerDeviceId, initiator, phase, expiresAt } = raw;
  if (typeof id !== "string" || id.length === 0 || id.length > 64) throw invalidReply("directed request");
  if (!isDeviceId(hostDeviceId) || !isDeviceId(controllerDeviceId)) throw invalidReply("directed request");
  if (initiator !== "host" && initiator !== "controller") throw invalidReply("directed request");
  if (!isDirectedPhase(phase)) throw invalidReply("directed request");
  if (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))) {
    throw invalidReply("directed request");
  }
  return { id, hostDeviceId, controllerDeviceId, initiator, phase, expiresAt };
}

/** Every row or nothing: a truncated inbox must not look like an empty one. */
export function toDirectedRequests(raw: unknown): readonly AccountDirectedRequest[] {
  if (!Array.isArray(raw)) throw invalidReply("directed request list");
  return raw.map((row) => toDirectedRequest(row));
}

/** The code appears only in the reply that has to show it, and only once. */
export function toDirectedResult(raw: unknown): AccountDirectedResult {
  if (!isRecord(raw)) throw invalidReply("directed result");
  const request = toDirectedRequest(isRecord(raw.request) ? raw.request : raw);
  const code = raw.code;
  if (code === undefined || code === null) return { request };
  if (typeof code !== "string" || code.length === 0 || code.length > 64) throw invalidReply("directed result");
  return { request, code };
}

function isCapabilities(value: unknown): value is AccountCapabilities {
  return isRecord(value) && typeof value.directedPairing === "boolean" && typeof value.passwordReset === "boolean";
}

/**
 * What this Desktop can actually execute. The service's own advertisement is
 * the only source: an unreadable answer reports nothing instead of claiming a
 * capability nobody verified.
 */
export async function toAccountCapabilities(
  service: Pick<DefaultAccountService, "accountCapabilities">,
): Promise<AccountCapabilities> {
  const advertised = await service.accountCapabilities();
  if (!isCapabilities(advertised)) return { directedPairing: false, passwordReset: false };
  return { directedPairing: advertised.directedPairing, passwordReset: advertised.passwordReset };
}
