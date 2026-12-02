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
  AccountDeviceView,
  AccountDisabledReason,
  AccountPendingDeviceView,
  AccountSharingView,
  AccountState,
  AccountTrust,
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
  | "setDeviceLabel";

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
  pairing: boolean;
  advanced: boolean;
};

export function accountSections(state: AccountState | null): AccountSectionVisibility {
  const signedIn = state !== null && state.email !== null;
  const trusted = state?.trust === "trusted";
  return {
    account: true,
    local: signedIn,
    devices: trusted,
    // A signed-in but untrusted device still shows the switch (disabled), so
    // the user learns what membership would give them (design P-04).
    sharing: signedIn,
    pairing: signedIn,
    advanced: trusted,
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
