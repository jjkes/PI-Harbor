/**
 * Pure presentation logic for the account settings page.
 *
 * Everything here maps an `AccountState` (plus form input) to copy keys, badge
 * tones, row order, and control visibility. No React, no IPC, no timers: the
 * page and its sections stay thin, and the rules are testable without a DOM.
 *
 * The view model never names a relay origin. `AccountState.relay` decides only
 * whether the account feature exists in this build.
 */
import type {
  AccountAlert,
  AccountAlertKind,
  AccountDeviceView,
  AccountDisabledReason,
  AccountPendingDeviceView,
  AccountSharingView,
  AccountState,
  AccountTrust,
  AccountVaultSyncView,
  ConfigSyncState,
  PermissionCeiling,
  SharingStatus,
} from "@pi-harbor/shared";
import type { ConnectionPath } from "@pi-harbor/shared/relay";

/** Badge tones the shared `Badge` primitive accepts. */
export type UiTone = "neutral" | "success" | "warning" | "error";

/* ---------------------------------------------------------------- trust --- */

export const TRUST_LABEL_KEYS: Record<AccountTrust, string> = {
  signedOut: "settings.account.local.trust.signedOut",
  genesisPending: "settings.account.local.trust.genesisPending",
  pendingPairing: "settings.account.local.trust.pendingPairing",
  trusted: "settings.account.local.trust.trusted",
  recoveryReview: "settings.account.local.trust.recoveryReview",
  disabled: "settings.account.local.trust.disabled",
  removed: "settings.account.local.trust.removed",
};

export const TRUST_HINT_KEYS: Partial<Record<AccountTrust, string>> = {
  genesisPending: "settings.account.local.genesisHint",
  pendingPairing: "settings.account.local.pendingPairingHint",
  recoveryReview: "settings.account.local.recoveryReviewHint",
  disabled: "settings.account.local.disabledHint",
  removed: "settings.account.local.removedHint",
};

const TRUST_TONES: Record<AccountTrust, UiTone> = {
  signedOut: "neutral",
  genesisPending: "warning",
  pendingPairing: "warning",
  trusted: "success",
  recoveryReview: "warning",
  disabled: "error",
  removed: "error",
};

export function trustLabelKey(trust: AccountTrust): string {
  return TRUST_LABEL_KEYS[trust];
}

export function trustTone(trust: AccountTrust): UiTone {
  return TRUST_TONES[trust];
}

export function trustHintKey(trust: AccountTrust): string | null {
  return TRUST_HINT_KEYS[trust] ?? null;
}

export const DISABLED_REASON_KEYS: Record<AccountDisabledReason, string> = {
  ledger_invalid: "settings.account.local.disabledReason.ledger_invalid",
  ledger_fork: "settings.account.local.disabledReason.ledger_fork",
  unsigned_self: "settings.account.local.disabledReason.unsigned_self",
  genesis_changed: "settings.account.local.disabledReason.genesis_changed",
};

export function disabledReasonKey(
  reason: AccountDisabledReason | undefined,
): string | null {
  return reason ? DISABLED_REASON_KEYS[reason] : null;
}

/* -------------------------------------------------------------- sharing --- */

export const SHARING_STATUS_KEYS: Record<SharingStatus, string> = {
  off: "settings.account.sharing.status.off",
  connecting: "settings.account.sharing.status.connecting",
  online: "settings.account.sharing.status.online",
  reconnecting: "settings.account.sharing.status.reconnecting",
  offline: "settings.account.sharing.status.offline",
};

const SHARING_STATUS_TONES: Record<SharingStatus, UiTone> = {
  off: "neutral",
  connecting: "neutral",
  online: "success",
  reconnecting: "warning",
  offline: "error",
};

export function sharingStatusKey(status: SharingStatus): string {
  return SHARING_STATUS_KEYS[status];
}

export function sharingStatusTone(status: SharingStatus): UiTone {
  return SHARING_STATUS_TONES[status];
}

export const CEILING_LABEL_KEYS: Record<PermissionCeiling, string> = {
  ask: "settings.account.sharing.ceilingAsk",
  "accept-edits": "settings.account.sharing.ceilingAcceptEdits",
  auto: "settings.account.sharing.ceilingAuto",
};

export const CEILING_ORDER: readonly PermissionCeiling[] = ["ask", "accept-edits", "auto"];

export function ceilingLabelKey(ceiling: PermissionCeiling): string {
  return CEILING_LABEL_KEYS[ceiling];
}

/**
 * A ceiling above `ask` lets a remote device change files or run commands
 * without a local confirmation, so the UI warns before it takes effect.
 */
export function isCeilingRelaxed(ceiling: PermissionCeiling): boolean {
  return ceiling !== "ask";
}

/** Counts the sharing section shows beside the switch. */
export function sharingOnlineSummary(sharing: AccountSharingView): {
  hosts: number;
  queued: number;
  running: number;
} {
  return {
    hosts: sharing.availableHosts,
    queued: sharing.inboundQueued,
    running: sharing.inboundRunning,
  };
}

/* -------------------------------------------------------------- devices --- */

const REMOTE_ONLY_PLATFORMS = ["android", "ios", "ipados"];

/**
 * A phone drives remote sessions and holds no vault key, so its row says so
 * instead of offering a capability it will never have.
 */
export function isRemoteOnlyDevice(device: AccountDeviceView): boolean {
  const platform = device.platform.toLowerCase();
  return REMOTE_ONLY_PLATFORMS.some((name) => platform.includes(name));
}

/** Self first, then online devices, then offline ones; stable within a group. */
export function sortDevicesForDisplay(
  devices: readonly AccountDeviceView[],
): AccountDeviceView[] {
  const rank = (device: AccountDeviceView) =>
    device.isSelf ? 0 : device.online ? 1 : 2;
  return [...devices].sort((left, right) => {
    const byRank = rank(left) - rank(right);
    if (byRank !== 0) return byRank;
    return left.joinedAt.localeCompare(right.joinedAt);
  });
}

export const DEVICE_VIA_KEYS: Record<AccountDeviceView["via"], string> = {
  genesis: "settings.account.devices.viaGenesis",
  pairing: "settings.account.devices.viaPairing",
  recovery: "settings.account.devices.viaRecovery",
};

export function deviceViaKey(device: AccountDeviceView): string {
  return DEVICE_VIA_KEYS[device.via];
}

/** Qualified attributes shown beside a device label, in reading order. */
export function deviceQualifierKeys(device: AccountDeviceView): string[] {
  const keys: string[] = [];
  if (device.isSelf) keys.push("settings.account.devices.thisDevice");
  if (isRemoteOnlyDevice(device)) keys.push("settings.account.devices.remoteOnly");
  if (device.via !== "genesis") keys.push(deviceViaKey(device));
  return keys;
}

export function deviceConnectionKey(device: AccountDeviceView): string {
  if (!device.online) return "settings.account.devices.offline";
  return device.sharing
    ? "settings.account.devices.onlineSharing"
    : "settings.account.devices.online";
}

export function deviceConnectionTone(device: AccountDeviceView): UiTone {
  if (!device.online) return "neutral";
  return device.sharing ? "success" : "neutral";
}

/*
 * How the row says the device is reached. The words are the user's, not the
 * transport's: "direct" and "forwarded", never the name of a protocol.
 */
export const DEVICE_PATH_LABEL_KEYS: Record<ConnectionPath, string> = {
  p2p: "settings.account.devices.pathP2p",
  relay: "settings.account.devices.pathRelay",
};

const DEVICE_PATH_HINT_KEYS: Record<ConnectionPath, string> = {
  p2p: "settings.account.devices.pathP2pHint",
  relay: "settings.account.devices.pathRelayHint",
};

/**
 * Direct and forwarded are both normal operating states, so neither wears a
 * warning tone; the neutral badge differs from "Offline" by its words.
 */
const DEVICE_PATH_TONES: Record<ConnectionPath, UiTone> = {
  p2p: "success",
  relay: "neutral",
};

/** The badge label for a path, or `null` when the route is unknown. */
export function devicePathKey(path: ConnectionPath | undefined): string | null {
  return path === undefined ? null : DEVICE_PATH_LABEL_KEYS[path];
}

/** The one-line explanation behind the badge, or `null` when unknown. */
export function devicePathHintKey(path: ConnectionPath | undefined): string | null {
  return path === undefined ? null : DEVICE_PATH_HINT_KEYS[path];
}

/** The badge tone for a path; unknown routes fall back to the neutral default. */
export function devicePathTone(path: ConnectionPath | undefined): UiTone {
  return path === undefined ? "neutral" : DEVICE_PATH_TONES[path];
}

export type DevicePathBadge = {
  readonly labelKey: string;
  readonly hintKey: string;
  readonly tone: UiTone;
};

/**
 * The path badge for a device row, or `null` when the row must show none.
 *
 * A route is only meaningful while the device is reachable, so an offline row
 * shows nothing even if a path somehow survived — the row itself stays, since
 * an offline device is still part of the account.
 */
export function devicePathBadge(device: AccountDeviceView): DevicePathBadge | null {
  if (!device.online || device.path === undefined) return null;
  const labelKey = devicePathKey(device.path);
  const hintKey = devicePathHintKey(device.path);
  if (labelKey === null || hintKey === null) return null;
  return { labelKey, hintKey, tone: devicePathTone(device.path) };
}

export function deviceVaultKey(device: AccountDeviceView): string {
  if (isRemoteOnlyDevice(device)) return "settings.account.devices.vaultRemoteOnly";
  return device.vaultAccess
    ? "settings.account.devices.vaultGranted"
    : "settings.account.devices.vaultNone";
}

/** Pending devices are relay-reported and unsigned; newest sighting first. */
export function sortPendingDevicesForDisplay(
  pending: readonly AccountPendingDeviceView[],
): AccountPendingDeviceView[] {
  return [...pending].sort((left, right) => right.seenAt.localeCompare(left.seenAt));
}

/* ---------------------------------------------------------------- alerts --- */

/**
 * How a notice is announced. Only what stops the account feature interrupts
 * the user; everything else is announced politely (design §7.4 P-19).
 */
export type AlertRole = "alert" | "status";

/**
 * Disabled reasons that stop the account feature (design §7.7). The chain was
 * reset (`genesis_changed`) leads back to pairing instead (P-21), so it is
 * announced like the notices rather than as an alert.
 */
const STOPPING_REASONS: readonly AccountDisabledReason[] = [
  "ledger_invalid",
  "ledger_fork",
  "unsigned_self",
];

export function disabledReasonRole(reason: AccountDisabledReason): AlertRole {
  return STOPPING_REASONS.includes(reason) ? "alert" : "status";
}

/** Alert kinds that stop the account feature: none of them today (P-19). */
const STOPPING_ALERT_KINDS: ReadonlySet<AccountAlertKind> = new Set<AccountAlertKind>();

export function alertRole(kind: AccountAlertKind): AlertRole {
  return STOPPING_ALERT_KINDS.has(kind) ? "alert" : "status";
}

export const ALERT_LABEL_KEYS: Record<AccountAlertKind, string> = {
  recovery_join: "settings.account.alerts.recoveryJoin",
  recovery_pending: "settings.account.alerts.recoveryPending",
  device_removed: "settings.account.alerts.deviceRemoved",
  ledger_stale: "settings.account.alerts.ledgerStale",
};

export function alertLabelKey(kind: AccountAlertKind): string {
  return ALERT_LABEL_KEYS[kind];
}

/**
 * Interpolation values for an alert's copy: the device label when the alert
 * carries one, and the notice's own time through the shared date helper.
 */
export function alertCopyParams(
  alert: AccountAlert,
  fallbackDevice: string,
): { device: string; date: string } {
  const label = alert.deviceLabel?.trim() ?? "";
  return {
    device: label === "" ? fallbackDevice : label,
    date: shortDate(alert.at),
  };
}

/** Newest first; the id breaks ties so arrival order never decides the list. */
export function sortAlertsForDisplay(alerts: readonly AccountAlert[]): AccountAlert[] {
  return [...alerts].sort(
    (left, right) => right.at.localeCompare(left.at) || left.id.localeCompare(right.id),
  );
}

/* --------------------------------------------------------------- actions --- */

export type AccountActionId =
  | "signIn"
  | "signOut"
  | "completeGenesis"
  | "createPairing"
  | "joinPairing"
  | "acceptPairing"
  | "cancelPairing"
  | "removeDevice"
  | "clearPendingDevice"
  | "setSharing"
  | "setSharingPolicy"
  | "changePassword"
  | "setDeviceLabel"
  | "setVaultSync"
  | "resolveVaultRollback"
  | "dismissAlert";

/**
 * Which controls the current state allows. An action that is disabled is still
 * rendered where the design shows it, so the user can read why it is off; the
 * page never hides a protection behind a silent no-op.
 */
export function isAccountActionEnabled(
  state: AccountState | null,
  action: AccountActionId,
): boolean {
  if (!state || !state.relay.configured) return false;
  const signedIn = state.email !== null;
  const trusted = state.trust === "trusted";
  switch (action) {
    case "signIn":
      return !signedIn;
    case "signOut":
      return signedIn;
    case "completeGenesis":
      return state.trust === "genesisPending";
    case "createPairing":
    case "changePassword":
    case "setDeviceLabel":
    case "clearPendingDevice":
      return trusted;
    case "joinPairing":
      return state.trust === "pendingPairing";
    case "acceptPairing":
      return trusted && state.pairing.incoming !== undefined;
    case "cancelPairing":
      return state.pairing.outgoing !== undefined || state.pairing.incoming !== undefined;
    case "removeDevice":
      return trusted && removableDevices(state).length > 0;
    case "setSharing":
      return trusted;
    case "setSharingPolicy":
      return trusted && state.sharing.enabled;
    case "setVaultSync":
      return vaultSyncSwitchGate(state).enabled;
    case "resolveVaultRollback":
      return vaultRollbackChoiceEnabled(state);
    case "dismissAlert":
      return signedIn;
    default:
      return false;
  }
}

/** Every device except this one; the account cannot remove its own device here. */
export function removableDevices(state: AccountState | null): AccountDeviceView[] {
  if (!state || state.trust !== "trusted") return [];
  return state.devices.filter((device) => !device.isSelf);
}

export function canRemoveDevice(
  state: AccountState | null,
  device: AccountDeviceView,
): boolean {
  return isAccountActionEnabled(state, "removeDevice") && !device.isSelf;
}

/** Sections the page renders for the current trust state. */
export type AccountSectionVisibility = {
  account: boolean;
  local: boolean;
  devices: boolean;
  sharing: boolean;
  /** Joining this device: the pairing-code form. */
  pairing: boolean;
  /** Recovery key setup, review, or joining with a recovery key. */
  recovery: boolean;
  /** A pending device's control code. */
  controlCode: boolean;
  /** What a trusted device changes rarely, behind one disclosure. */
  advanced: boolean;
};

/**
 * A device whose trust is still being established keeps the step it is waiting
 * on in the open; only a trusted device folds the occasional setup under the
 * Advanced disclosure.
 */
export function accountSections(state: AccountState | null): AccountSectionVisibility {
  const signedIn = state !== null && state.email !== null;
  const trust = state?.trust;
  return {
    account: true,
    local: signedIn,
    devices: trust === "trusted",
    // A signed-in but untrusted device still shows the switch (disabled), so
    // the user learns what membership would give them (design P-04).
    sharing: signedIn,
    pairing: trust === "pendingPairing",
    recovery:
      trust === "genesisPending" || trust === "pendingPairing" || trust === "recoveryReview",
    controlCode: trust === "pendingPairing",
    advanced: trust === "trusted",
  };
}

/* ------------------------------------------------------------ sign in --- */

export type SignInFormState = {
  email: string;
  password: string;
  setupCode: string;
  /** The "我有一串开通码" disclosure is open. */
  setupMode: boolean;
};

export type SignInField = "email" | "password" | "setupCode";

export type SignInValidation = {
  valid: boolean;
  errors: Partial<Record<SignInField, string>>;
};

const EMAIL_MAX_LENGTH = 254;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+$/;
const SETUP_CODE_MAX_LENGTH = 64;

/**
 * Mirrors `AccountSignInRequestSchema` closely enough to catch a typo before a
 * round trip, without rejecting an address the service would accept.
 */
export function validateSignIn(form: SignInFormState): SignInValidation {
  const errors: SignInValidation["errors"] = {};
  const email = form.email.trim();
  if (email.length === 0) {
    errors.email = "settings.account.signIn.errorEmail";
  } else if (email.length > EMAIL_MAX_LENGTH || !EMAIL_SHAPE.test(email)) {
    errors.email = "settings.account.signIn.errorEmailFormat";
  }
  if (form.password.length === 0) {
    errors.password = "settings.account.signIn.errorPassword";
  }
  if (form.setupMode) {
    const code = form.setupCode.trim();
    if (code.length === 0 || code.length > SETUP_CODE_MAX_LENGTH) {
      errors.setupCode = "settings.account.signIn.errorSetupCode";
    }
  }
  return { valid: Object.keys(errors).length === 0, errors };
}

/** The trimmed request body, with the setup code only when the field is open. */
export function signInRequest(form: SignInFormState): {
  email: string;
  password: string;
  setupCode?: string;
} {
  const setupCode = form.setupCode.trim();
  return {
    email: form.email.trim(),
    password: form.password,
    ...(form.setupMode && setupCode.length > 0 ? { setupCode } : {}),
  };
}

/* ------------------------------------------------------ password change --- */

export const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 200;

export type PasswordChangeFormState = { current: string; next: string };

export type PasswordChangeValidation = {
  valid: boolean;
  errors: Partial<Record<"current" | "next", string>>;
};

export function validatePasswordChange(
  form: PasswordChangeFormState,
): PasswordChangeValidation {
  const errors: PasswordChangeValidation["errors"] = {};
  if (form.current.length === 0) {
    errors.current = "settings.account.advanced.errorCurrent";
  }
  if (form.next.length < PASSWORD_MIN_LENGTH || form.next.length > PASSWORD_MAX_LENGTH) {
    errors.next = "settings.account.advanced.errorNext";
  } else if (form.next === form.current) {
    errors.next = "settings.account.advanced.errorSame";
  }
  return { valid: Object.keys(errors).length === 0, errors };
}

/* ------------------------------------------------------------ pairing --- */

const PAIRING_CODE_LENGTH = 20;

/** Pairing codes ignore case and separators on entry (design P-04). */
export function normalizePairingCode(value: string): string {
  return value.replace(/[^0-9a-z]/gi, "").toUpperCase().slice(0, PAIRING_CODE_LENGTH);
}

/** Groups a normalized code in fours for display: `7KQ2-M9XD-…`. */
export function formatPairingCode(value: string): string {
  const normalized = normalizePairingCode(value);
  const groups: string[] = [];
  for (let index = 0; index < normalized.length; index += 4) {
    groups.push(normalized.slice(index, index + 4));
  }
  return groups.join("-");
}

export function isCompletePairingCode(value: string): boolean {
  return normalizePairingCode(value).length === PAIRING_CODE_LENGTH;
}

/* ---------------------------------------------------------- countdowns --- */

export type PairingCountdown = {
  expired: boolean;
  remainingMs: number;
  /** `m:ss`, for the "expires in" line. */
  label: string;
};

/**
 * Time left before a pairing session dies, recomputed from the wall clock on
 * every render so a suspended or throttled renderer cannot drift.
 */
export function pairingCountdown(expiresAt: string, now: number): PairingCountdown {
  const deadline = Date.parse(expiresAt);
  const remainingMs = Number.isNaN(deadline) ? 0 : Math.max(0, deadline - now);
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return {
    expired: remainingMs <= 0,
    remainingMs,
    label: `${minutes}:${String(seconds).padStart(2, "0")}`,
  };
}

/** A date-only label for a device's join time; an unparsable stamp stays raw. */
export function shortDate(value: string): string {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return new Date(parsed).toISOString().slice(0, 10);
}

/* ------------------------------------------------------------ vault sync --- */

export const VAULT_SYNC_BACKEND_KEYS: Record<"account" | "s3" | "none", string> = {
  account: "settings.account.vaultSync.backendAccount",
  s3: "settings.account.vaultSync.backendS3",
  none: "settings.account.vaultSync.backendNone",
};

/** The storage label for `vaultSync.backend`; `null` means nothing is set up. */
export function vaultSyncBackendKey(backend: AccountVaultSyncView["backend"]): string {
  return VAULT_SYNC_BACKEND_KEYS[backend ?? "none"];
}

export function vaultSyncBackendTone(backend: AccountVaultSyncView["backend"]): UiTone {
  return backend === "account" ? "success" : "neutral";
}

/** The switch's own state line, linked to the switch through `aria-describedby`. */
export function vaultSyncStatusKey(enabled: boolean): string {
  return enabled ? "settings.account.vaultSync.statusOn" : "settings.account.vaultSync.statusOff";
}

/** Whether a control is live, and the copy key explaining why it is not. */
export type ActionGate = { enabled: boolean; reasonKey: string | null };

/**
 * P-12 / T-UI-02: the vault sync switch needs a trusted device and must not
 * fight the S3 bucket chosen on the Cloud sync page. A disabled switch keeps
 * its reason visible instead of silently doing nothing.
 */
export function vaultSyncSwitchGate(state: AccountState | null): ActionGate {
  if (!state || !state.relay.configured) {
    return { enabled: false, reasonKey: "settings.account.vaultSync.unavailable" };
  }
  if (state.vaultSync.backend === "s3") {
    return { enabled: false, reasonKey: "settings.account.vaultSync.s3Disabled" };
  }
  if (state.trust !== "trusted") {
    return { enabled: false, reasonKey: "settings.account.vaultSync.untrusted" };
  }
  return { enabled: true, reasonKey: null };
}

/** The badge tone for the sync state; anything needing attention warns. */
export function vaultSyncStatusTone(vaultSync: AccountVaultSyncView): UiTone {
  if (
    vaultSync.rollback ||
    vaultSync.fork ||
    vaultSync.rotationPending ||
    vaultSync.authRequired
  ) {
    return "warning";
  }
  return vaultSync.enabled ? "success" : "neutral";
}

/** A rollback choice needs a suspected rollback on a trusted, account-backed device. */
export function vaultRollbackChoiceEnabled(state: AccountState | null): boolean {
  if (!state || state.trust !== "trusted") return false;
  return state.vaultSync.rollback && state.vaultSync.backend !== "s3";
}

export type VaultSyncNotice = { id: string; key: string; role: AlertRole };

/**
 * What the vault sync state has to say, in reading order. What needs a
 * decision (a suspected rollback, a fork) announces itself; what is merely in
 * progress stays polite. Conflicts ride along with their count.
 */
export function vaultSyncNotices(vaultSync: AccountVaultSyncView): VaultSyncNotice[] {
  const notices: VaultSyncNotice[] = [];
  if (vaultSync.rollback) {
    notices.push({ id: "rollback", key: "settings.account.vaultSync.rollback", role: "alert" });
  }
  if (vaultSync.fork) {
    notices.push({ id: "fork", key: "settings.account.vaultSync.fork", role: "alert" });
  }
  if (vaultSync.rotationPending) {
    notices.push({
      id: "rotation",
      key: "settings.account.vaultSync.rotationPending",
      role: "status",
    });
  }
  if (vaultSync.authRequired) {
    notices.push({ id: "auth", key: "settings.account.vaultSync.authRequired", role: "status" });
  }
  if (vaultSync.conflicts > 0) {
    notices.push({ id: "conflicts", key: "settings.account.vaultSync.conflicts", role: "status" });
  }
  return notices;
}

/* ------------------------------------------------- config sync backend --- */

/** P-13: the two storage choices the Cloud sync page offers. */
export type ConfigSyncBackendChoice = "s3" | "account";

export const CONFIG_SYNC_BACKEND_LABEL_KEYS: Record<ConfigSyncBackendChoice, string> = {
  s3: "settings.configSync.backendSelect.optionS3",
  account: "settings.configSync.backendSelect.optionAccount",
};

/**
 * P-13: the account vault is offered only to a signed-in, trusted device. The
 * reason is returned with the gate so the option can say why it is off.
 */
export function configSyncBackendOption(
  account: AccountState | null,
  backend: ConfigSyncBackendChoice,
): ActionGate {
  if (backend === "s3") return { enabled: true, reasonKey: null };
  if (!account || !account.relay.configured) {
    return { enabled: false, reasonKey: "settings.configSync.backendSelect.unavailable" };
  }
  if (account.email === null) {
    return { enabled: false, reasonKey: "settings.configSync.backendSelect.signInRequired" };
  }
  if (account.trust !== "trusted") {
    return { enabled: false, reasonKey: "settings.configSync.backendSelect.trustRequired" };
  }
  return { enabled: true, reasonKey: null };
}

/**
 * Which backend the Cloud sync state reports. Hosts from before HC-11 omit the
 * discriminator, so `account` detail or a configured S3 connection decides.
 */
export function configSyncBackendOf(
  state: Pick<ConfigSyncState, "backend" | "configured" | "account"> | null,
): ConfigSyncBackendChoice | null {
  if (!state) return null;
  if (state.backend === "account" || state.backend === "s3") return state.backend;
  if (state.account !== undefined) return "account";
  return state.configured ? "s3" : null;
}

/* ------------------------------------------------------- alert actions --- */

/** P-19: the per-notice dismiss button's visible and accessible copy keys. */
export const ALERT_DISMISS_KEY = "settings.account.alerts.dismiss";
export const ALERT_DISMISS_ARIA_KEY = "settings.account.alerts.dismissAria";

/**
 * P-19 / P-21: a stopped or removed device only leaves the alert list by
 * signing out, so the alert card offers that way out explicitly.
 */
export function alertSignOutAvailable(state: AccountState | null): boolean {
  if (!state || !state.relay.configured || state.email === null) return false;
  return state.trust === "disabled" || state.trust === "removed";
}

/* --------------------------------------------------------- account hub --- */

/**
 * The three subviews of the account destination (design §2). Switching one is
 * navigation only: no trust, grant or sharing state changes with it.
 */
export const ACCOUNT_HUB_SUBVIEWS = ["devices", "sharing", "security"] as const;

export type AccountHubSubview = (typeof ACCOUNT_HUB_SUBVIEWS)[number];

export function accountHubTabKey(subview: AccountHubSubview): string {
  return `settings.account.hub.tabs.${subview}`;
}

/* -------------------------------------------------- directed requests --- */

/**
 * The request shape the renderer reads. It is declared here rather than
 * imported so this module stays free of the IPC client; the client's
 * `DirectedRequest` is structurally identical.
 */
export type DirectedRequestPhase =
  | "waiting"
  | "ready"
  | "confirming"
  | "granted"
  | "declined"
  | "canceled"
  | "expired"
  | "failed";

export type DirectedRequestView = {
  readonly id: string;
  readonly hostDeviceId: string;
  readonly controllerDeviceId: string;
  readonly initiator: "host" | "controller";
  readonly phase: DirectedRequestPhase;
  readonly expiresAt: string;
};

const DIRECTED_TERMINAL_PHASES: ReadonlySet<DirectedRequestPhase> = new Set<DirectedRequestPhase>([
  "granted",
  "declined",
  "canceled",
  "expired",
  "failed",
]);

export function isDirectedTerminal(phase: DirectedRequestPhase): boolean {
  return DIRECTED_TERMINAL_PHASES.has(phase);
}

/**
 * A request this machine may still act on. A terminal phase is never live, and
 * with a clock a deadline that has already passed is stale here even before the
 * relay's next answer says so.
 */
export function directedIsLive(request: DirectedRequestView, now?: number): boolean {
  if (isDirectedTerminal(request.phase)) return false;
  if (now === undefined) return true;
  return !pairingCountdown(request.expiresAt, now).expired;
}

/** The role this machine plays, or `null` when it is not a party. */
export function directedLocalRole(
  request: DirectedRequestView,
  selfDeviceId: string | null | undefined,
): "host" | "controller" | null {
  if (!selfDeviceId) return null;
  if (request.hostDeviceId === selfDeviceId) return "host";
  if (request.controllerDeviceId === selfDeviceId) return "controller";
  return null;
}

export function directedPeerDeviceId(
  request: DirectedRequestView,
  selfDeviceId: string | null | undefined,
): string | null {
  const role = directedLocalRole(request, selfDeviceId);
  if (role === "host") return request.controllerDeviceId;
  if (role === "controller") return request.hostDeviceId;
  return null;
}

/**
 * A live request needs this machine when the next step is ours: a peer that
 * has not answered yet, or a code only this machine can enter. Waiting on the
 * other end is not actionable, so it never inflates the count.
 */
export function directedNeedsLocalAction(
  request: DirectedRequestView,
  selfDeviceId: string | null | undefined,
  now?: number,
): boolean {
  if (!directedIsLive(request, now)) return false;
  const role = directedLocalRole(request, selfDeviceId);
  if (role === null) return false;
  if (role === "host") return request.phase === "ready";
  return request.phase === "waiting";
}

/** The footer count: actionable requests, never online devices. */
export function countActionableDirectedRequests(
  requests: readonly DirectedRequestView[],
  selfDeviceId: string | null | undefined,
  now?: number,
): number {
  return requests.filter((request) => directedNeedsLocalAction(request, selfDeviceId, now)).length;
}

export type DirectedAction = "accept" | "decline" | "cancel";

/**
 * The answers this machine may give, in the relay's own rules:
 *
 * - only a request that is still waiting or still holds a live code can be
 *   answered at all;
 * - the side that started the request can only cancel it, never decline it;
 * - the invited side can decline — including the Host a controller asked first,
 *   whose ready request may still be refused;
 * - only the invited controller of a Host invitation can accept, and only while
 *   the invitation waits;
 * - a redeemed (`confirming`) request and every terminal one offer nothing:
 *   the Host has already written its own grant, so no answer may undo it.
 */
export function directedAvailableActions(
  request: DirectedRequestView,
  selfDeviceId: string | null | undefined,
  now?: number,
): readonly DirectedAction[] {
  const role = directedLocalRole(request, selfDeviceId);
  if (role === null) return [];
  if (!directedIsLive(request, now)) return [];
  if (request.phase !== "waiting" && request.phase !== "ready") return [];
  const actions: DirectedAction[] = [];
  if (request.phase === "waiting" && role === "controller" && request.initiator === "host") {
    actions.push("accept");
  }
  actions.push(request.initiator === role ? "cancel" : "decline");
  return actions;
}

/** Only the Host redeems a code, and only while the request still holds one. */
export function directedCanRedeem(
  request: DirectedRequestView,
  selfDeviceId: string | null | undefined,
  now?: number,
): boolean {
  return (
    directedLocalRole(request, selfDeviceId) === "host" &&
    request.phase === "ready" &&
    directedIsLive(request, now)
  );
}

/** A code is shown only to the controller whose live request still holds it. */
export function directedCanShowCode(
  request: DirectedRequestView,
  selfDeviceId: string | null | undefined,
  now?: number,
): boolean {
  return (
    directedLocalRole(request, selfDeviceId) === "controller" &&
    request.phase === "ready" &&
    directedIsLive(request, now)
  );
}

/** Actionable first, then the soonest deadline; the id breaks ties. */
export function sortDirectedRequests(
  requests: readonly DirectedRequestView[],
  selfDeviceId: string | null | undefined,
  now?: number,
): DirectedRequestView[] {
  const rank = (request: DirectedRequestView) =>
    directedNeedsLocalAction(request, selfDeviceId, now) ? 0 : 1;
  return [...requests].sort((left, right) => {
    const byRank = rank(left) - rank(right);
    if (byRank !== 0) return byRank;
    const byDeadline = left.expiresAt.localeCompare(right.expiresAt);
    return byDeadline !== 0 ? byDeadline : left.id.localeCompare(right.id);
  });
}

/**
 * The live request between this machine and one peer, if there is one. With a
 * `localRole` the match also follows the direction: a candidate that would make
 * this machine the Host only matches a request this machine hosts.
 */
export function liveDirectedRequest(
  requests: readonly DirectedRequestView[],
  selfDeviceId: string | null | undefined,
  peerDeviceId: string,
  localRole?: "host" | "controller",
): DirectedRequestView | null {
  for (const request of requests) {
    if (isDirectedTerminal(request.phase)) continue;
    const role = directedLocalRole(request, selfDeviceId);
    if (role === null) continue;
    if (localRole !== undefined && role !== localRole) continue;
    if (directedPeerDeviceId(request, selfDeviceId) === peerDeviceId) return request;
  }
  return null;
}

export const DIRECTED_PHASE_KEYS: Record<DirectedRequestPhase, string> = {
  waiting: "settings.account.hub.requests.phaseWaiting",
  ready: "settings.account.hub.requests.phaseReady",
  confirming: "settings.account.hub.requests.phaseConfirming",
  granted: "settings.account.hub.requests.phaseGranted",
  declined: "settings.account.hub.requests.phaseDeclined",
  canceled: "settings.account.hub.requests.phaseCanceled",
  expired: "settings.account.hub.requests.phaseExpired",
  failed: "settings.account.hub.requests.phaseFailed",
};

export function directedPhaseKey(phase: DirectedRequestPhase): string {
  return DIRECTED_PHASE_KEYS[phase];
}

const DIRECTED_PHASE_TONES: Record<DirectedRequestPhase, UiTone> = {
  waiting: "warning",
  ready: "warning",
  confirming: "neutral",
  granted: "success",
  declined: "neutral",
  canceled: "neutral",
  expired: "neutral",
  failed: "error",
};

export function directedPhaseTone(phase: DirectedRequestPhase): UiTone {
  return DIRECTED_PHASE_TONES[phase];
}

/**
 * Copy key naming the direction from this machine's point of view.
 *
 * The local role alone is not the direction: a request the peer started reads
 * differently from one this machine started. A trusted Host that was asked for
 * access shows "the device requests this computer", never "this computer
 * invites the device".
 */
export function directedDirectionKey(
  request: DirectedRequestView,
  selfDeviceId: string | null | undefined,
): string {
  const localRole = directedLocalRole(request, selfDeviceId);
  const localStarted = localRole !== null && request.initiator === localRole;
  if (localRole === "host") {
    return localStarted
      ? "settings.account.hub.requests.directionHost"
      : "settings.account.hub.requests.directionController";
  }
  return localStarted
    ? "settings.account.hub.requests.directionLocalRequest"
    : "settings.account.hub.requests.directionPeerInvite";
}

export const DIRECTED_CODE_LENGTH = 6;

/** Digits only, leading zeros kept, never longer than six. */
export function normalizeDirectedCode(value: string): string {
  return value.replace(/[^0-9]/g, "").slice(0, DIRECTED_CODE_LENGTH);
}

export function isCompleteDirectedCode(value: string): boolean {
  return normalizeDirectedCode(value).length === DIRECTED_CODE_LENGTH;
}

/* ------------------------------------------------- pairing candidates --- */

export type DirectedCandidate = {
  readonly deviceId: string;
  readonly label: string;
  readonly platform: string;
  readonly fingerprint: string;
  /** The role this machine would play; the peer takes the other one. */
  readonly localRole: "host" | "controller";
  /** A live request with this peer replaces the start action. */
  readonly live: DirectedRequestView | null;
};

/** Reads the host role from the device summary; the platform never decides it. */
function hostFlag(device: unknown): boolean {
  return (device as { isHost?: unknown } | null | undefined)?.isHost === true;
}

/**
 * Who this machine may start a directed request with, one candidate per
 * direction.
 *
 * Only a trusted machine that is itself a Host may invite a controller (§3.3):
 * an untrusted machine, and a computer without a ledger Host id, never send an
 * invitation. Every other device is a target in the direction its own role
 * allows:
 *
 * - A peer that runs a Host (`isHost === true`) may be asked to host this
 *   machine, and — when this machine can invite — may also be invited, so two
 *   computers that both run a Host pair either way.
 * - A peer that is not a Host can only ever be the controller this machine
 *   invites: a joined phone, and a row whose role the mapping did not report,
 *   are never treated as a Host. The platform never decides a role.
 * - A pending device is not on the chain yet, so a trusted Host may invite it
 *   as a controller; it is never asked to host anything, and it is not offered
 *   twice once the same id is already on the chain.
 *
 * Each candidate only matches a live request in its own direction, and self
 * and duplicates are never offered.
 */
export function directedCandidates(
  state: AccountState | null,
  requests: readonly DirectedRequestView[],
): DirectedCandidate[] {
  if (!state || state.email === null) return [];
  const selfId = state.self?.deviceId ?? null;
  if (selfId === null) return [];
  // Trust and the ledger's own Host id both have to hold before this machine
  // may invite anybody.
  const canInvite = state.trust === "trusted" && hostFlag(state.self);
  const candidates: DirectedCandidate[] = [];
  const seen = new Set<string>();
  const offer = (
    deviceId: string,
    label: string,
    platform: string,
    fingerprint: string,
    peerIsHost: boolean,
  ) => {
    if (deviceId === selfId || seen.has(deviceId)) return;
    seen.add(deviceId);
    const directions: readonly ("host" | "controller")[] = [
      ...(canInvite ? (["host"] as const) : []),
      ...(peerIsHost ? (["controller"] as const) : []),
    ];
    for (const localRole of directions) {
      candidates.push({
        deviceId,
        label,
        platform,
        fingerprint,
        localRole,
        live: liveDirectedRequest(requests, selfId, deviceId, localRole),
      });
    }
  };
  for (const device of state.devices) {
    if (device.isSelf) continue;
    // An absent `isHost` is not a Host: only the ledger's own Host id decides,
    // so a phone or a computer without one is never asked to host.
    offer(
      device.deviceId,
      device.label,
      device.platform,
      device.fingerprint,
      device.isHost === true,
    );
  }
  for (const pending of state.pendingDevices ?? []) {
    // Not on the chain yet, and never a Host: it can only be invited.
    offer(pending.deviceId, pending.label, pending.platform, pending.fingerprint, false);
  }
  return candidates;
}

/** A grant can be withdrawn without removing the device from the account. */
export function canRevokeController(state: AccountState | null, deviceId: string): boolean {
  if (!state || state.trust !== "trusted") return false;
  if (state.self?.deviceId === deviceId) return false;
  return (state.authorizedControllerIds ?? []).includes(deviceId);
}

/* ------------------------------------------------------ footer menu --- */

export type AccountMenuEntryId =
  | "unavailable"
  | "signIn"
  | "recover"
  | "review"
  | "devices"
  | "pairDevice"
  | "finishSetup"
  | "sharing"
  | "security"
  | "signOut";

export type AccountMenuEntry = {
  readonly id: AccountMenuEntryId;
  readonly key: string;
  /** The subview the entry opens; `null` opens the account page itself. */
  readonly subview: AccountHubSubview | null;
};

export type AccountMenuModel = {
  readonly signedIn: boolean;
  /** The initial shown on the collapsed button; never an address. */
  readonly initial: string;
  /** Actionable requests, not online devices. */
  readonly count: number;
  readonly deviceCount: number;
  readonly entries: readonly AccountMenuEntry[];
};

/** Devices counted once each, this device included. */
export function accountDeviceCount(state: AccountState | null): number {
  if (!state) return 0;
  const ids = new Set<string>();
  for (const device of state.devices) ids.add(device.deviceId);
  if (state.self?.deviceId) ids.add(state.self.deviceId);
  return ids.size;
}

/**
 * The sidebar footer menu. Entries navigate; none of them authorizes anything,
 * toggles sharing or mints a code.
 */
export function accountMenuModel(
  state: AccountState | null,
  requests: readonly DirectedRequestView[] = [],
): AccountMenuModel {
  const email = state?.email ?? null;
  const initial = email !== null && email.trim().length > 0 ? email.trim().charAt(0).toUpperCase() : "";
  const deviceCount = accountDeviceCount(state);
  if (!state || !state.relay.configured) {
    return {
      signedIn: false,
      initial,
      count: 0,
      deviceCount,
      entries: [{ id: "unavailable", key: "settings.account.hub.menu.unavailable", subview: null }],
    };
  }
  if (email === null) {
    return {
      signedIn: false,
      initial,
      count: 0,
      deviceCount,
      entries: [
        { id: "signIn", key: "settings.account.hub.menu.signIn", subview: null },
        { id: "recover", key: "settings.account.hub.menu.recover", subview: null },
      ],
    };
  }
  const count = countActionableDirectedRequests(requests, state.self?.deviceId ?? null);
  const entries: AccountMenuEntry[] = [];
  if (count > 0) {
    entries.push({ id: "review", key: "settings.account.hub.menu.review", subview: "devices" });
  }
  if (state.trust === "recoveryReview" || state.trust === "disabled" || state.trust === "removed") {
    // A review or a stopped device promotes its next safe action instead.
    entries.push({ id: "security", key: "settings.account.hub.menu.security", subview: "security" });
  } else {
    entries.push({ id: "devices", key: "settings.account.hub.menu.devices", subview: "devices" });
    entries.push(
      state.trust === "trusted"
        ? { id: "pairDevice", key: "settings.account.hub.menu.pairDevice", subview: "devices" }
        : { id: "finishSetup", key: "settings.account.hub.menu.finishSetup", subview: "devices" },
    );
    entries.push({ id: "sharing", key: "settings.account.hub.menu.sharing", subview: "sharing" });
    entries.push({ id: "security", key: "settings.account.hub.menu.security", subview: "security" });
  }
  entries.push({ id: "signOut", key: "settings.account.hub.menu.signOut", subview: null });
  return { signedIn: true, initial, count, deviceCount, entries };
}

/* ------------------------------------------------------ password reset --- */

export type PasswordResetFormState = {
  email: string;
  resetCode: string;
  newPassword: string;
  confirm: string;
};

export type PasswordResetField = keyof PasswordResetFormState;

export type PasswordResetValidation = {
  valid: boolean;
  errors: Partial<Record<PasswordResetField, string>>;
};

/**
 * A reset code is not an activation code, a control code or a recovery key, so
 * this form never accepts one in place of another.
 */
export function validatePasswordReset(form: PasswordResetFormState): PasswordResetValidation {
  const errors: PasswordResetValidation["errors"] = {};
  const email = form.email.trim();
  if (email.length === 0) {
    errors.email = "settings.account.signIn.errorEmail";
  } else if (email.length > EMAIL_MAX_LENGTH || !EMAIL_SHAPE.test(email)) {
    errors.email = "settings.account.signIn.errorEmailFormat";
  }
  if (form.resetCode.trim().length === 0) {
    errors.resetCode = "settings.account.hub.reset.errorCode";
  }
  if (form.newPassword.length < PASSWORD_MIN_LENGTH || form.newPassword.length > PASSWORD_MAX_LENGTH) {
    errors.newPassword = "settings.account.advanced.errorNext";
  } else if (form.newPassword !== form.confirm) {
    errors.confirm = "settings.account.hub.reset.errorConfirm";
  }
  return { valid: Object.keys(errors).length === 0, errors };
}
