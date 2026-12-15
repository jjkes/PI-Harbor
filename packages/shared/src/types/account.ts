import Type from "typebox";
import { ControlCodeRedeemRequestSchema } from "../relay/control-code.js";
import type { ConnectionPath } from "../relay/link.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

/*
 * The account surface between Electron main and the renderer (detailed design
 * §7.2). Main synthesises `AccountState` from the relay client's snapshot; it
 * never carries a token, a private key, a vault key, a pairing code or a
 * recovery key.
 */

export const ACCOUNT_TRUST_STATES = [
  "signedOut",
  "genesisPending",
  "pendingPairing",
  "trusted",
  "recoveryReview",
  "disabled",
  "removed",
] as const;
export type AccountTrust = (typeof ACCOUNT_TRUST_STATES)[number];

export const ACCOUNT_DISABLED_REASONS = [
  "ledger_invalid",
  "ledger_fork",
  "unsigned_self",
  "genesis_changed",
] as const;
export type AccountDisabledReason = (typeof ACCOUNT_DISABLED_REASONS)[number];

export const SHARING_STATUSES = ["off", "connecting", "online", "reconnecting", "offline"] as const;
export type SharingStatus = (typeof SHARING_STATUSES)[number];

/** Mirrors the host-core permission ceiling (host-core `permissions.rs`). */
export const PERMISSION_CEILINGS = ["ask", "accept-edits", "auto"] as const;
/**
 * Literal by literal: `Type.Union` over a mapped array widens the static type to
 * `never`, which would make every payload with a ceiling unconstructible.
 */
export const PermissionCeilingSchema = Type.Union([
  Type.Literal("ask"),
  Type.Literal("accept-edits"),
  Type.Literal("auto"),
]);
export type PermissionCeiling = Static<typeof PermissionCeilingSchema>;

export interface AccountRelayInfo {
  /** False when the build carries no relay origin. */
  configured: boolean;
  /** The origin baked into the build; never a user-editable field. */
  origin: string | null;
  displayName: string | null;
  reachable: boolean | null;
}

export interface AccountDeviceView {
  deviceId: string;
  /** The first 12 characters of `deviceId`, in groups of four. */
  fingerprint: string;
  label: string;
  platform: string;
  joinedAt: string;
  via: "genesis" | "pairing" | "recovery";
  isSelf: boolean;
  online: boolean;
  sharing: boolean;
  /**
   * How this device is reached right now: a direct peer-to-peer path, or
   * forwarded by the relay. Absent while the device is offline or before the
   * first connection, so the UI never guesses.
   */
  path?: ConnectionPath;
  vaultAccess: boolean;
  lastSignedAt?: string;
  /**
   * True when the ledger records a non-empty Host id for this device (§3.3).
   * Never derived from the platform: a row without a Host id is not a Host.
   * Omitted when the device is not a Host, so an absent value reads as "no".
   */
  isHost?: boolean;
}

export interface AccountPendingDeviceView {
  deviceId: string;
  fingerprint: string;
  label: string;
  platform: string;
  seenAt: string;
}

export interface AccountPairingView {
  outgoing?: { pairingId: string; expiresAt: string; state: "open" | "expired" | "invalidated" };
  incoming?: {
    pairingId: string;
    label: string;
    platform: string;
    fingerprint: string;
    /** Absent on older hosts; only an explicit true allows a vault grant. */
    canGrantVault?: boolean;
  };
}

export interface AccountSharingView {
  enabled: boolean;
  status: SharingStatus;
  ceiling: PermissionCeiling;
  localApprovalOnly: boolean;
  availableHosts: number;
  inboundQueued: number;
  inboundRunning: number;
}

export interface AccountRemovalView {
  deviceId: string;
  label: string;
  at: string;
  hosts: { deviceId: string; label: string; acked: boolean }[];
}

export interface AccountRecoveryView {
  state: "unset" | "active" | "pending";
  effectiveAt?: string;
  initiatedBy?: string;
  reviewNeedsKey?: boolean;
}

export interface AccountVaultSyncView {
  enabled: boolean;
  backend: "account" | "s3" | null;
  lastSyncedAt?: string;
  conflicts: number;
  rollback: boolean;
  fork: boolean;
  rotationPending: boolean;
  authRequired: boolean;
}

export const ACCOUNT_ALERT_KINDS = [
  "recovery_join",
  "device_removed",
  "recovery_pending",
  "ledger_stale",
] as const;
export type AccountAlertKind = (typeof ACCOUNT_ALERT_KINDS)[number];

export interface AccountAlert {
  id: string;
  at: string;
  deviceLabel?: string;
  kind: AccountAlertKind;
}

export interface AccountState {
  relay: AccountRelayInfo;
  email: string | null;
  trust: AccountTrust;
  disabledReason?: AccountDisabledReason;
  self?: { deviceId: string; fingerprint: string; label: string; platform: string; isHost?: boolean };
  /** `os` when the platform keystore protects the secret, `fallback` otherwise. */
  secretProtection: "os" | "fallback";
  devices: AccountDeviceView[];
  /** Controllers explicitly authorized on this Desktop, not all trusted devices. */
  authorizedControllerIds?: string[];
  pendingDevices: AccountPendingDeviceView[];
  pairing: AccountPairingView;
  sharing: AccountSharingView;
  removals: AccountRemovalView[];
  undeliveredWithdrawals: { hostDeviceId: string; label: string; since: string }[];
  recovery: AccountRecoveryView;
  vaultSync: AccountVaultSyncView;
  alerts: AccountAlert[];
}

/* IPC request bodies. Main validates each one before it acts on it. */

export const AccountSignInRequestSchema = Type.Object(
  {
    email: Type.String({ minLength: 3, maxLength: 254 }),
    password: Type.String({ minLength: 1, maxLength: 200 }),
    setupCode: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);
export type AccountSignInRequest = Static<typeof AccountSignInRequestSchema>;

export const AccountCompleteGenesisRequestSchema = Type.Object(
  { includeRecovery: Type.Boolean() },
  { additionalProperties: false },
);
export type AccountCompleteGenesisRequest = Static<typeof AccountCompleteGenesisRequestSchema>;

export const AccountChangePasswordRequestSchema = Type.Object(
  {
    current: Type.String({ minLength: 1, maxLength: 200 }),
    next: Type.String({ minLength: 8, maxLength: 200 }),
  },
  { additionalProperties: false },
);
export type AccountChangePasswordRequest = Static<typeof AccountChangePasswordRequestSchema>;

export const AccountSetDeviceLabelRequestSchema = Type.Object(
  { label: Type.String({ minLength: 1, maxLength: 64 }) },
  { additionalProperties: false },
);
export type AccountSetDeviceLabelRequest = Static<typeof AccountSetDeviceLabelRequestSchema>;

export const AccountAuthorizeControlCodeRequestSchema = ControlCodeRedeemRequestSchema;
export type AccountAuthorizeControlCodeRequest = Static<typeof AccountAuthorizeControlCodeRequestSchema>;

/** A one-time reply only. Never include the code in state or notifications. */
export const AccountControlCodeCreatedSchema = Type.Object(
  { code: ControlCodeRedeemRequestSchema.properties.code, expiresAt: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
export type AccountControlCodeCreated = Static<typeof AccountControlCodeCreatedSchema>;

export const AccountPairingJoinRequestSchema = Type.Object(
  { code: Type.String({ minLength: 1, maxLength: 64 }) },
  { additionalProperties: false },
);
export type AccountPairingJoinRequest = Static<typeof AccountPairingJoinRequestSchema>;

export const AccountPairingAcceptRequestSchema = Type.Object(
  { pairingId: Type.String({ minLength: 1, maxLength: 32 }), grantVault: Type.Boolean() },
  { additionalProperties: false },
);
export type AccountPairingAcceptRequest = Static<typeof AccountPairingAcceptRequestSchema>;

export const AccountPairingCancelRequestSchema = Type.Object(
  {
    pairingId: Type.String({ minLength: 1, maxLength: 32 }),
    reason: Type.Union([Type.Literal("user"), Type.Literal("fingerprint_mismatch")]),
  },
  { additionalProperties: false },
);
export type AccountPairingCancelRequest = Static<typeof AccountPairingCancelRequestSchema>;

/**
 * What `pairingCreate` answers (design §7.2). The code is in this reply only:
 * it is never persisted, never pushed with `AccountState`, and the relay never
 * learns it (§3.8).
 */
export const AccountPairingCreatedSchema = Type.Object(
  {
    pairingId: Type.String({ minLength: 1, maxLength: 32 }),
    code: Type.String({ minLength: 1, maxLength: 64 }),
    expiresAt: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type AccountPairingCreated = Static<typeof AccountPairingCreatedSchema>;

/**
 * What `recoveryCreate` answers (design §3.9, P-10). The key is shown once, is
 * never persisted, and never appears in `AccountState`.
 */
export const AccountRecoveryCreatedSchema = Type.Object(
  { recoveryKey: Type.String({ minLength: 1, maxLength: 64 }) },
  { additionalProperties: false },
);
export type AccountRecoveryCreated = Static<typeof AccountRecoveryCreatedSchema>;

/** Joining with a recovery key (design §3.9, P-11). */
export const AccountRecoveryUseRequestSchema = Type.Object(
  { recoveryKey: Type.String({ minLength: 1, maxLength: 128 }) },
  { additionalProperties: false },
);
export type AccountRecoveryUseRequest = Static<typeof AccountRecoveryUseRequestSchema>;

/** Finishing the review: which devices to drop, and the key typed again. */
export const AccountRecoveryConfirmReviewRequestSchema = Type.Object(
  {
    remove: Type.Array(Type.String({ minLength: 1, maxLength: 32 }), { maxItems: 1000 }),
    recoveryKey: Type.String({ minLength: 1, maxLength: 128 }),
  },
  { additionalProperties: false },
);
export type AccountRecoveryConfirmReviewRequest = Static<
  typeof AccountRecoveryConfirmReviewRequestSchema
>;

/** Replacing the key; the key in force makes the change take effect at once. */
export const AccountRecoveryReplaceRequestSchema = Type.Object(
  { currentRecoveryKey: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })) },
  { additionalProperties: false },
);
export type AccountRecoveryReplaceRequest = Static<typeof AccountRecoveryReplaceRequestSchema>;

/** The new key, plus when it takes effect: `null` means immediately (design §3.9). */
export const AccountRecoveryReplacedSchema = Type.Object(
  {
    recoveryKey: Type.String({ minLength: 1, maxLength: 64 }),
    effectiveAt: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  },
  { additionalProperties: false },
);
export type AccountRecoveryReplaced = Static<typeof AccountRecoveryReplacedSchema>;

export const AccountRemoveDeviceRequestSchema = Type.Object(
  { deviceId: Type.String({ minLength: 1, maxLength: 32 }) },
  { additionalProperties: false },
);
export type AccountRemoveDeviceRequest = Static<typeof AccountRemoveDeviceRequestSchema>;

export const AccountSetSharingRequestSchema = Type.Object(
  { enabled: Type.Boolean() },
  { additionalProperties: false },
);
export type AccountSetSharingRequest = Static<typeof AccountSetSharingRequestSchema>;

export const AccountSetSharingPolicyRequestSchema = Type.Object(
  {
    ceiling: Type.Optional(PermissionCeilingSchema),
    localApprovalOnly: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type AccountSetSharingPolicyRequest = Static<typeof AccountSetSharingPolicyRequestSchema>;

/** P-12/P-13: turns the account vault backend on or off (detailed design §6.11). */
export const AccountSetVaultSyncRequestSchema = Type.Object(
  { enabled: Type.Boolean() },
  { additionalProperties: false },
);
export type AccountSetVaultSyncRequest = Static<typeof AccountSetVaultSyncRequestSchema>;

/** §6.9: the user chooses which side wins a suspected vault rollback. */
export const AccountResolveVaultRollbackRequestSchema = Type.Object(
  { choice: Type.Union([Type.Literal("remote"), Type.Literal("local")]) },
  { additionalProperties: false },
);
export type AccountResolveVaultRollbackRequest = Static<
  typeof AccountResolveVaultRollbackRequestSchema
>;

/** P-08/P-19: marks one local security notice as read; the id is never a secret. */
export const AccountDismissAlertRequestSchema = Type.Object(
  { alertId: Type.String({ minLength: 1, maxLength: 128 }) },
  { additionalProperties: false },
);
export type AccountDismissAlertRequest = Static<typeof AccountDismissAlertRequestSchema>;

/** A device fingerprint, `k3m9-x2pq-7tvd` (overview §8.1). */
export function deviceFingerprint(deviceId: string): string {
  const head = deviceId.slice(0, 12);
  return [head.slice(0, 4), head.slice(4, 8), head.slice(8, 12)].filter(Boolean).join("-");
}

/*
 * Directed pairing, strict password reset, controller revocation and
 * capability advertisement (design 2026-12-15 §4, §5, §6).
 *
 * Main validates every request body against these schemas before the account
 * service sees it, and narrows every answer to the fields below: a directed
 * row carries no code, no account id, no key and no trust record. The six-digit
 * code exists only in the one reply that has to show it.
 */

export const ACCOUNT_DIRECTED_PHASES = [
  "waiting",
  "ready",
  "confirming",
  "granted",
  "declined",
  "canceled",
  "expired",
  "failed",
] as const;
export type AccountDirectedPhase = (typeof ACCOUNT_DIRECTED_PHASES)[number];

/** Literal by literal, like `PermissionCeilingSchema`: a mapped union widens. */
export const AccountDirectedPhaseSchema = Type.Union([
  Type.Literal("waiting"),
  Type.Literal("ready"),
  Type.Literal("confirming"),
  Type.Literal("granted"),
  Type.Literal("declined"),
  Type.Literal("canceled"),
  Type.Literal("expired"),
  Type.Literal("failed"),
]);

/** One short-lived rendezvous record; a request is never a permission (§5). */
export const AccountDirectedRequestSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64 }),
    hostDeviceId: Type.String({ minLength: 1, maxLength: 32 }),
    controllerDeviceId: Type.String({ minLength: 1, maxLength: 32 }),
    initiator: Type.Union([Type.Literal("host"), Type.Literal("controller")]),
    phase: AccountDirectedPhaseSchema,
    expiresAt: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type AccountDirectedRequest = Static<typeof AccountDirectedRequestSchema>;

/** The only reply that may carry a code: it is shown once and never stored. */
export const AccountDirectedResultSchema = Type.Object(
  {
    request: AccountDirectedRequestSchema,
    code: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);
export type AccountDirectedResult = Static<typeof AccountDirectedResultSchema>;

export const AccountDirectedStartRequestSchema = Type.Object(
  {
    peerDeviceId: Type.String({ minLength: 1, maxLength: 32 }),
    /** This device's own role in the pair; the direction is spelled out first. */
    role: Type.Union([Type.Literal("host"), Type.Literal("controller")]),
  },
  { additionalProperties: false },
);
export type AccountDirectedStartRequest = Static<typeof AccountDirectedStartRequestSchema>;

export const AccountDirectedRespondRequestSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64 }),
    action: Type.Union([Type.Literal("accept"), Type.Literal("decline"), Type.Literal("cancel")]),
  },
  { additionalProperties: false },
);
export type AccountDirectedRespondRequest = Static<typeof AccountDirectedRespondRequestSchema>;

/** The Host redeems the peer device's code against this exact request (§5). */
export const AccountDirectedAuthorizeRequestSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64 }),
    code: Type.String({ minLength: 1, maxLength: 64 }),
  },
  { additionalProperties: false },
);
export type AccountDirectedAuthorizeRequest = Static<typeof AccountDirectedAuthorizeRequestSchema>;

/**
 * §4: a reset code is not an activation, control, pairing or recovery code.
 * The new password follows the existing password policy (`changePassword`).
 */
export const AccountResetPasswordRequestSchema = Type.Object(
  {
    email: Type.String({ minLength: 3, maxLength: 254 }),
    resetCode: Type.String({ minLength: 1, maxLength: 64 }),
    newPassword: Type.String({ minLength: 8, maxLength: 200 }),
  },
  { additionalProperties: false },
);
export type AccountResetPasswordRequest = Static<typeof AccountResetPasswordRequestSchema>;

/** Revoking one controller's grant is distinct from removing the device. */
export const AccountRevokeControllerRequestSchema = Type.Object(
  { deviceId: Type.String({ minLength: 1, maxLength: 32 }) },
  { additionalProperties: false },
);
export type AccountRevokeControllerRequest = Static<typeof AccountRevokeControllerRequestSchema>;

/** Advertised independently: a relay may serve one operation and not the other. */
export const AccountCapabilitiesSchema = Type.Object(
  { directedPairing: Type.Boolean(), passwordReset: Type.Boolean() },
  { additionalProperties: false },
);
export type AccountCapabilities = Static<typeof AccountCapabilitiesSchema>;
