/**
 * The renderer's single door to the account IPC surface.
 *
 * A wrapper, not a service: it shapes the request bodies the shared schemas
 * already define and turns every failure into one vocabulary — a copy key for
 * the user plus the untouched code for diagnostics. Sections never build a
 * message from a raw provider string, and never see an origin.
 */
import type {
  AccountChangePasswordRequest,
  AccountCompleteGenesisRequest,
  AccountPairingAcceptRequest,
  AccountPairingCancelRequest,
  AccountPairingCreated,
  AccountPairingJoinRequest,
  AccountRecoveryConfirmReviewRequest,
  AccountRecoveryReplaceRequest,
  AccountRecoveryUseRequest,
  AccountRemoveDeviceRequest,
  AccountSetDeviceLabelRequest,
  AccountSetSharingPolicyRequest,
  AccountSetSharingRequest,
  AccountSignInRequest,
  AccountState,
} from "@pi-harbor/shared";
import type { RelayErrorCode } from "@pi-harbor/shared/relay";
import { api } from "../../lib/api";

/** A failure the user can be told about: copy key plus the raw code. */
export type AccountFailure = {
  /** The exact code main returned, kept for logs and bug reports. */
  code: string | null;
  /** i18n key under `settings.account.errors.*`. */
  messageKey: string;
};

const FALLBACK_KEY = "settings.account.errors.generic";

/**
 * Every code the account surface can produce, folded into the handful of
 * situations a user can act on. Codes arrive from the relay (through main) and
 * from main itself when it refuses a request before it leaves the machine.
 */
const ERROR_KEYS: Record<RelayErrorCode, string> = {
  RELAY_BAD_REQUEST: FALLBACK_KEY,
  RELAY_AUTH_REQUIRED: "settings.account.errors.auth",
  RELAY_SETUP_CODE_REQUIRED: "settings.account.errors.setupCode",
  RELAY_ACCOUNT_DISABLED: "settings.account.errors.disabled",
  RELAY_FORBIDDEN: "settings.account.errors.auth",
  RELAY_NOT_FOUND: FALLBACK_KEY,
  RELAY_INTERNAL: FALLBACK_KEY,
  RELAY_RATE_LIMITED: "settings.account.errors.rateLimited",
  RELAY_PRECONDITION_FAILED: FALLBACK_KEY,
  RELAY_NOT_CONFIGURED: "settings.account.errors.unavailable",
  RELAY_ORIGIN_MISMATCH: "settings.account.errors.unavailable",
  DEVICE_PENDING: "settings.account.errors.devicePending",
  DEVICE_BLOCKED: "settings.account.errors.deviceBlocked",
  DEVICE_LIMIT: "settings.account.errors.deviceLimit",
  LEDGER_INVALID: "settings.account.errors.trust",
  LEDGER_FULL: "settings.account.errors.trust",
  LEDGER_CONFLICT: "settings.account.errors.trust",
  LEDGER_RATE_LIMITED: "settings.account.errors.rateLimited",
  LEDGER_FORK: "settings.account.errors.trust",
  PAIRING_EXPIRED: "settings.account.errors.pairingExpired",
  VAULT_KEY_UNTRUSTED: "settings.account.errors.vault",
  VAULT_QUOTA_EXCEEDED: "settings.account.errors.vault",
  VAULT_ROTATION_PENDING: "settings.account.errors.vault",
  RECOVERY_KEY_INVALID: "settings.account.errors.recoveryKey",
};

/** Codes main raises on its own side of the bridge. */
const LOCAL_ERROR_KEYS: Record<string, string> = {
  NETWORK_ERROR: "settings.account.errors.unavailable",
  HOST_UNAVAILABLE: "settings.account.errors.unavailable",
  TIMEOUT: "settings.account.errors.unavailable",
  UNAUTHORIZED: "settings.account.errors.auth",
  CONFLICT: "settings.account.errors.generic",
  INVALID_ARGUMENT: "settings.account.errors.generic",
  INVALID_PARAMS: "settings.account.errors.generic",
  NOT_FOUND: "settings.account.errors.generic",
  UNSUPPORTED: "settings.account.errors.generic",
};

function isRelayCode(code: string): code is RelayErrorCode {
  return Object.prototype.hasOwnProperty.call(ERROR_KEYS, code);
}

/** The copy key for one code; unknown codes stay generic. */
export function accountErrorKey(code: string | null): string {
  if (!code) return FALLBACK_KEY;
  if (isRelayCode(code)) return ERROR_KEYS[code];
  return LOCAL_ERROR_KEYS[code] ?? FALLBACK_KEY;
}

/**
 * Reads the code off a rejected invoke. The bridge attaches `code`; guards that
 * refuse before the bridge attaches `errorCode`, so both are honoured.
 */
export function accountErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const record = error as { code?: unknown; errorCode?: unknown };
  if (typeof record.code === "string" && record.code.length > 0) return record.code;
  if (typeof record.errorCode === "string" && record.errorCode.length > 0) {
    return record.errorCode;
  }
  return null;
}

export function describeAccountError(error: unknown): AccountFailure {
  const code = accountErrorCode(error);
  return { code, messageKey: accountErrorKey(code) };
}

/** A rejected account request, already reduced to copy plus code. */
export class AccountRequestError extends Error {
  readonly failure: AccountFailure;

  constructor(failure: AccountFailure) {
    super(failure.code ?? failure.messageKey);
    this.name = "AccountRequestError";
    this.failure = failure;
  }
}

/** Normalizes anything thrown by the client back into the same shape. */
export function toAccountFailure(error: unknown): AccountFailure {
  if (error instanceof AccountRequestError) return error.failure;
  return describeAccountError(error);
}

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new AccountRequestError(describeAccountError(error));
  }
}

/**
 * One method per channel. Each answers the whole `AccountState`, so callers
 * replace their snapshot instead of patching individual fields.
 */
export const accountClient = {
  getState: () => call(() => api.accountGetState()),
  signIn: (input: AccountSignInRequest) => call(() => api.accountSignIn(input)),
  completeGenesis: (input: AccountCompleteGenesisRequest) =>
    call(() => api.accountCompleteGenesis(input)),
  signOut: () => call(() => api.accountSignOut()),
  changePassword: (input: AccountChangePasswordRequest) =>
    call(() => api.accountChangePassword(input)),
  setDeviceLabel: (input: AccountSetDeviceLabelRequest) =>
    call(() => api.accountSetDeviceLabel(input)),
  /** The only answer that carries a pairing code; the UI shows it once (§7.2). */
  pairingCreate: () => call(() => api.accountPairingCreate()),
  pairingJoin: (input: AccountPairingJoinRequest) =>
    call(() => api.accountPairingJoin(input)),
  pairingAccept: (input: AccountPairingAcceptRequest) =>
    call(() => api.accountPairingAccept(input)),
  pairingCancel: (input: AccountPairingCancelRequest) =>
    call(() => api.accountPairingCancel(input)),
  /** The only answers that carry a recovery key; the UI shows each one once (§3.9). */
  recoveryCreate: () => call(() => api.accountRecoveryCreate()),
  recoveryUse: (input: AccountRecoveryUseRequest) => call(() => api.accountRecoveryUse(input)),
  recoveryConfirmReview: (input: AccountRecoveryConfirmReviewRequest) =>
    call(() => api.accountRecoveryConfirmReview(input)),
  recoveryReplace: (input: AccountRecoveryReplaceRequest) =>
    call(() => api.accountRecoveryReplace(input)),
  removeDevice: (input: AccountRemoveDeviceRequest) =>
    call(() => api.accountRemoveDevice(input)),
  clearPendingDevice: (deviceId: string) =>
    call(() => api.accountClearPendingDevice({ deviceId })),
  setSharing: (input: AccountSetSharingRequest) => call(() => api.accountSetSharing(input)),
  setSharingPolicy: (input: AccountSetSharingPolicyRequest) =>
    call(() => api.accountSetSharingPolicy(input)),
  /** Fires whenever main's snapshot changes; the payload is the whole state. */
  subscribe: (listener: (state: AccountState) => void) => api.onAccountChanged(listener),
};
