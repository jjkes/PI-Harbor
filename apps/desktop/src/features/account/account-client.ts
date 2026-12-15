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
  AccountCapabilities,
  AccountDirectedAuthorizeRequest,
  AccountDirectedRequest,
  AccountDirectedRespondRequest,
  AccountDirectedResult,
  AccountDirectedStartRequest,
  AccountResetPasswordRequest,
  AccountRevokeControllerRequest,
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
import { accountErrorKey as relayAccountErrorKey, isRelayErrorKey } from "@pi-harbor/i18n";
import { api, type VaultRollbackChoice } from "../../lib/api";

/**
 * The directed-pairing shapes the Desktop UI renders (design 2026-12-15 §5).
 * They are defined once in `@pi-harbor/shared`; the renderer never imports the
 * relay client for them, and a row carries no code, no key and no trust record.
 */
export type DirectedRequest = AccountDirectedRequest;
export type DirectedResult = AccountDirectedResult;

/** A failure the user can be told about: copy key plus the raw code. */
export type AccountFailure = {
  /** The exact code main returned, kept for logs and bug reports. */
  code: string | null;
  /** i18n key under `settings.account.errors.*`. */
  messageKey: string;
};

const FALLBACK_KEY = "settings.account.errors.generic";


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

/** The copy key for one code; unknown codes stay generic. */
export function accountErrorKey(code: string | null): string {
  if (!code) return FALLBACK_KEY;
  // The relay's codes are mapped once, in `@pi-harbor/i18n`, so the phone's
  // sign-in and pairing screens say the same thing as this page.
  if (isRelayErrorKey(code)) return relayAccountErrorKey(code);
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
  createControlCode: () => call(() => api.accountCreateControlCode()),
  authorizeControlCode: (code: string) => call(() => api.accountAuthorizeControlCode({ code })),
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
  /**
   * Vault sync (detailed design §7.2, P-12, P-13). `enabled` is the whole
   * request: choosing the account vault on the Cloud sync page is `true`,
   * switching back to S3 is `false`.
   */
  accountSetVaultSync: (enabled: boolean) =>
    call(() => api.accountSetVaultSync({ enabled })),
  /** Resolves a suspected vault rollback by keeping the remote or local side. */
  accountResolveVaultRollback: (choice: VaultRollbackChoice) =>
    call(() => api.accountResolveVaultRollback({ choice })),
  /** Marks one notice as read on this device only (P-19). */
  accountDismissAlert: (alertId: string) =>
    call(() => api.accountDismissAlert({ alertId })),
  /**
   * Directed pairing, strict reset, controller revocation and capabilities
   * (design 2026-12-15 §4-§6). Each method names the same operation the account
   * service exposes, and every failure still arrives as `AccountRequestError`.
   */
  listDirectedRequests: () => call(() => api.accountListDirectedRequests()),
  /** `role` is this device's own role; the direction is spelled out before sending. */
  startDirectedPairing: (input: AccountDirectedStartRequest) =>
    call(() => api.accountStartDirectedPairing(input)),
  respondDirectedPairing: (input: AccountDirectedRespondRequest) =>
    call(() => api.accountRespondDirectedPairing(input)),
  /** The Host redeems the peer's code against this exact request. */
  authorizeDirectedPairing: (input: AccountDirectedAuthorizeRequest) =>
    call(() => api.accountAuthorizeDirectedPairing(input)),
  /** §4: a verified reset changes the password and does not sign this device in. */
  resetPassword: (input: AccountResetPasswordRequest) => call(() => api.accountResetPassword(input)),
  /** Revokes one controller's grant; it does not remove the device. */
  revokeController: (deviceId: string) => call(() => api.accountRevokeController({ deviceId })),
  accountCapabilities: () => call(() => api.accountCapabilities()),
  /** Fires whenever main's snapshot changes; the payload is the whole state. */
  subscribe: (listener: (state: AccountState) => void) => api.onAccountChanged(listener),
};
