/*
 * The account IPC surface (detailed design §5.4, §7.2).
 *
 * One handler per channel. Every payload is checked against the shared schema
 * before anything acts on it, so a malformed call never reaches the account
 * client, and the reply to a mutation is always the whole desensitised
 * `AccountState` — the renderer replaces its snapshot instead of patching
 * fields.
 *
 * Handlers only call `AccountController`; there is no SQLite access, no HTTP
 * call, and no forwarding of a caller-chosen name to host-core. Codes the relay
 * sent pass through untouched so the renderer can map them to copy (§7.7).
 */
import Type from "typebox";
import * as Value from "typebox/value";
import {
  AccountAuthorizeControlCodeRequestSchema,
  AccountChangePasswordRequestSchema,
  AccountCompleteGenesisRequestSchema,
  AccountControlCodeCreatedSchema,
  AccountDirectedAuthorizeRequestSchema,
  AccountDirectedRespondRequestSchema,
  AccountDirectedStartRequestSchema,
  AccountResetPasswordRequestSchema,
  AccountRevokeControllerRequestSchema,
  AccountDismissAlertRequestSchema,
  AccountPairingAcceptRequestSchema,
  AccountPairingCancelRequestSchema,
  AccountPairingJoinRequestSchema,
  AccountRecoveryConfirmReviewRequestSchema,
  AccountRecoveryReplaceRequestSchema,
  AccountRecoveryUseRequestSchema,
  AccountRemoveDeviceRequestSchema,
  AccountResolveVaultRollbackRequestSchema,
  AccountSetDeviceLabelRequestSchema,
  AccountSetSharingPolicyRequestSchema,
  AccountSetSharingRequestSchema,
  AccountSetVaultSyncRequestSchema,
  AccountSignInRequestSchema,
  type AccountState,
  ErrorCodes,
  IPC,
} from "@pi-harbor/shared";
import { AccountStateError, isRelayError } from "@pi-harbor/relay-client/account";
import type { Logger } from "../logger";
import type { AccountController } from "../account/controller";
import type { IpcRegistrar } from "./types";

/** Neither relay messages nor unexpected errors may echo a submitted control code. */
async function runControl<T>(operation: () => Promise<T>, logger?: Logger): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const relay = isRelayError(error) ? error : undefined;
    const code = relay?.code ?? (error instanceof AccountStateError ? ErrorCodes.CONFLICT :
      error instanceof Error && "errorCode" in error ? error.errorCode : undefined);
    const errorCode = typeof code === "string" && /^[A-Z_]+$/.test(code) ? code : ErrorCodes.INTERNAL;
    if (errorCode === ErrorCodes.INTERNAL) {
      logger?.app("lifecycle", "error", "account control request failed", { event: "account.requestFailed" });
    }
    throw Object.assign(new Error("account control request failed"), {
      errorCode,
      data: { httpStatus: relay?.httpStatus, retryAfterMs: relay?.retryAfterMs },
    });
  }
}

export function registerAccountIpc({
  registrar,
  controller,
  logger,
}: {
  registrar: IpcRegistrar;
  controller: AccountController;
  /** Optional so a test can register the handlers without a logger. */
  logger?: Logger;
}): void {
  const operate = (operation: () => Promise<AccountState>) => run(operation, logger);
  registrar.handleWithEvent(IPC.invoke.accountGetState, async (event) => {
    registrar.assertMainWindowSender(event);
    return controller.getState();
  });

  registrar.handleWithEvent(IPC.invoke.accountSignIn, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountSignInRequestSchema, raw, "signIn");
    return operate(() => controller.signIn(input));
  });

  registrar.handleWithEvent(IPC.invoke.accountCompleteGenesis, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountCompleteGenesisRequestSchema, raw, "completeGenesis");
    return operate(() => controller.completeGenesis(input));
  });

  registrar.handleWithEvent(IPC.invoke.accountSignOut, async (event) => {
    registrar.assertMainWindowSender(event);
    return operate(() => controller.signOut());
  });

  registrar.handleWithEvent(IPC.invoke.accountChangePassword, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountChangePasswordRequestSchema, raw, "changePassword");
    return operate(() => controller.changePassword(input));
  });

  registrar.handleWithEvent(IPC.invoke.accountSetDeviceLabel, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountSetDeviceLabelRequestSchema, raw, "setDeviceLabel");
    return operate(() => controller.setDeviceLabel(input.label));
  });

  registrar.handleWithEvent(IPC.invoke.accountCreateControlCode, async (event) => {
    registrar.assertMainWindowSender(event);
    return runControl(async () => {
      const result = await controller.createControlCode();
      if (!Value.Check(AccountControlCodeCreatedSchema, result) || !Number.isFinite(Date.parse(result.expiresAt))) {
        throw new Error("invalid control code reply");
      }
      return result;
    }, logger);
  });
  registrar.handleWithEvent(IPC.invoke.accountAuthorizeControlCode, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountAuthorizeControlCodeRequestSchema, raw, "authorizeControlCode");
    return runControl(() => controller.authorizeControlCode(input), logger);
  });

  // Directed pairing, strict reset, controller revocation and capabilities
  // (design 2026-12-15 §4-§6). Every one takes the same main-window check and
  // the same schema validation as the channels above; the answers are already
  // narrowed by Main, so no ledger record or trust ever crosses the bridge.
  registrar.handleWithEvent(IPC.invoke.accountListDirectedRequests, async (event) => {
    registrar.assertMainWindowSender(event);
    return run(() => controller.listDirectedRequests(), logger);
  });

  registrar.handleWithEvent(IPC.invoke.accountStartDirectedPairing, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountDirectedStartRequestSchema, raw, "startDirectedPairing");
    // `runControl`: the answer may carry a code, and no failure may echo one.
    return runControl(() => controller.startDirectedPairing(input), logger);
  });

  registrar.handleWithEvent(IPC.invoke.accountRespondDirectedPairing, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountDirectedRespondRequestSchema, raw, "respondDirectedPairing");
    return runControl(() => controller.respondDirectedPairing(input), logger);
  });

  registrar.handleWithEvent(IPC.invoke.accountAuthorizeDirectedPairing, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountDirectedAuthorizeRequestSchema, raw, "authorizeDirectedPairing");
    return runControl(async () => {
      await controller.authorizeDirectedPairing(input);
      return null;
    }, logger);
  });

  registrar.handleWithEvent(IPC.invoke.accountResetPassword, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountResetPasswordRequestSchema, raw, "resetPassword");
    // A reset code and a new password must never reach a log or an error.
    return runControl(async () => {
      await controller.resetPassword(input);
      return null;
    }, logger);
  });

  registrar.handleWithEvent(IPC.invoke.accountRevokeController, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountRevokeControllerRequestSchema, raw, "revokeController");
    return run(async () => {
      await controller.revokeController(input.deviceId);
      return null;
    }, logger);
  });

  registrar.handleWithEvent(IPC.invoke.accountCapabilities, async (event) => {
    registrar.assertMainWindowSender(event);
    return run(() => controller.accountCapabilities(), logger);
  });

  // Pairing: a code is never logged and never echoed back (§5.4). `pairingCreate`
  // is the only reply that carries one, because the user has to read it aloud.
  registrar.handleWithEvent(IPC.invoke.accountPairingCreate, async (event) => {
    registrar.assertMainWindowSender(event);
    return run(() => controller.pairingCreate(), logger);
  });
  registrar.handleWithEvent(IPC.invoke.accountPairingJoin, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountPairingJoinRequestSchema, raw, "pairingJoin");
    return operate(() => controller.pairingJoin(input));
  });
  registrar.handleWithEvent(IPC.invoke.accountPairingAccept, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountPairingAcceptRequestSchema, raw, "pairingAccept");
    return operate(() => controller.pairingAccept(input));
  });
  registrar.handleWithEvent(IPC.invoke.accountPairingCancel, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountPairingCancelRequestSchema, raw, "pairingCancel");
    return operate(() => controller.pairingCancel(input));
  });

  // Recovery key (design §3.9). `recoveryCreate` and `recoveryReplace` are the
  // only replies that carry a code; neither is logged, and neither reaches a
  // state push.
  registrar.handleWithEvent(IPC.invoke.accountRecoveryCreate, async (event) => {
    registrar.assertMainWindowSender(event);
    return run(async () => controller.recoveryCreate(), logger);
  });
  registrar.handleWithEvent(IPC.invoke.accountRecoveryUse, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountRecoveryUseRequestSchema, raw, "recoveryUse");
    return operate(() => controller.recoveryUse(input.recoveryKey));
  });
  registrar.handleWithEvent(IPC.invoke.accountRecoveryConfirmReview, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountRecoveryConfirmReviewRequestSchema, raw, "recoveryConfirmReview");
    return operate(() => controller.recoveryConfirmReview(input));
  });
  registrar.handleWithEvent(IPC.invoke.accountRecoveryReplace, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountRecoveryReplaceRequestSchema, raw, "recoveryReplace");
    return run(() => controller.recoveryReplace(input), logger);
  });

  registrar.handleWithEvent(IPC.invoke.accountRemoveDevice, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountRemoveDeviceRequestSchema, raw, "removeDevice");
    return operate(() => controller.removeDevice(input.deviceId));
  });

  registrar.handleWithEvent(IPC.invoke.accountClearPendingDevice, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountRemoveDeviceRequestSchema, raw, "clearPendingDevice");
    return operate(() => controller.clearPendingDevice(input.deviceId));
  });

  registrar.handleWithEvent(IPC.invoke.accountSetSharing, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountSetSharingRequestSchema, raw, "setSharing");
    return operate(() => controller.setSharing(input.enabled));
  });

  registrar.handleWithEvent(IPC.invoke.accountSetSharingPolicy, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountSetSharingPolicyRequestSchema, raw, "setSharingPolicy");
    return operate(() => controller.setSharingPolicy(input));
  });

  // Vault sync and notices (P-12, P-13, P-19; detailed design §5.4, §6.8, §6.11).
  // These three change host-core state or local account files, so they take the
  // same main-window check and schema validation as every other mutation.
  registrar.handleWithEvent(IPC.invoke.accountSetVaultSync, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountSetVaultSyncRequestSchema, raw, "setVaultSync");
    return operate(() => controller.setVaultSync(input.enabled));
  });

  registrar.handleWithEvent(IPC.invoke.accountResolveVaultRollback, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountResolveVaultRollbackRequestSchema, raw, "resolveVaultRollback");
    return operate(() => controller.resolveVaultRollback(input.choice));
  });

  registrar.handleWithEvent(IPC.invoke.accountDismissAlert, async (event, raw: unknown) => {
    registrar.assertMainWindowSender(event);
    const input = parse(AccountDismissAlertRequestSchema, raw, "dismissAlert");
    return operate(() => controller.dismissAlert(input.alertId));
  });
}

type Static<T extends Type.TSchema> = Type.Static<T>;

/**
 * Validate with the shared schema. The message names the request, never the
 * value: a password, a setup code or a pairing code must not reach a log or an
 * error message (overview §14.2).
 */
function parse<T extends Type.TSchema>(schema: T, input: unknown, name: string): Static<T> {
  if (!Value.Check(schema, input)) {
    throw Object.assign(new Error(`invalid ${name} request`), {
      errorCode: ErrorCodes.INVALID_PARAMS,
    });
  }
  return input;
}

/**
 * Run one account operation, translating its failure into an IPC code. An
 * unexpected failure is logged without its payload and reported as `INTERNAL`
 * (detailed design §5.4), so a bug stays diagnosable instead of silent.
 */
async function run<T>(operation: () => Promise<T>, logger?: Logger): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toIpcError(error, logger);
  }
}

function toIpcError(error: unknown, logger?: Logger): Error {
  if (isRelayError(error)) {
    // The code and message are passed through; §7.7 maps them to localized copy.
    return Object.assign(new Error(error.message), {
      errorCode: error.code,
      data: {
        ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
        ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
        ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
        ...(error.marker === undefined ? {} : { marker: error.marker }),
      },
    });
  }
  if (error instanceof AccountStateError) {
    // The account is in a state that does not allow the operation (§3.13).
    return Object.assign(new Error(error.message), { errorCode: ErrorCodes.CONFLICT });
  }
  // Nothing here interpolates a request value, so no password, setup code or
  // pairing code can reach the log through this path.
  logger?.app("lifecycle", "error", "account request failed unexpectedly", {
    event: "account.requestFailed",
    data: { message: error instanceof Error ? error.message : String(error) },
  });
  return error instanceof Error ? error : new Error(String(error));
}
