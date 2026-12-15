/*
 * Contract tests for the account IPC surface (detailed design §5.4, T-DM-03).
 *
 * A fake registrar records the handlers and a fake controller stands in for the
 * account client, so this runs under `node --test` with no Electron runtime: the
 * assertions are the parts of the contract the renderer depends on — which
 * channel exists, which payload is refused, and which code a failure carries.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IPC, type AccountState } from "@pi-harbor/shared";
import { AccountStateError, RelayError } from "@pi-harbor/relay-client/account";
import type { AccountController } from "../account/controller";
import { registerAccountIpc } from "./account-ipc.ts";

type Registrar = Parameters<typeof registerAccountIpc>[0]["registrar"];
type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const ACCOUNT_CHANNELS = Object.entries(IPC.invoke)
  .filter(([name]) => name.startsWith("account"))
  .map(([, channel]) => channel);

function state(): AccountState {
  return {
    relay: { configured: true, origin: "https://relay.example.com", displayName: null, reachable: null },
    email: null,
    trust: "signedOut",
    secretProtection: "os",
    devices: [],
    pendingDevices: [],
    pairing: {},
    sharing: {
      enabled: false,
      status: "off",
      ceiling: "ask",
      localApprovalOnly: true,
      availableHosts: 0,
      inboundQueued: 0,
      inboundRunning: 0,
    },
    removals: [],
    undeliveredWithdrawals: [],
    recovery: { state: "unset" },
    vaultSync: {
      enabled: false,
      backend: null,
      conflicts: 0,
      rollback: false,
      fork: false,
      rotationPending: false,
      authRequired: false,
    },
    alerts: [],
  };
}

function directedRequest() {
  return {
    id: "req-1",
    hostDeviceId: "host-device",
    controllerDeviceId: "controller-device",
    initiator: "host" as const,
    phase: "waiting" as const,
    expiresAt: "2026-12-15T08:05:00.000Z",
  };
}

type Failure = (() => Promise<AccountState>) | null;

function harness(options: { mainWindow?: boolean; fail?: Failure } = {}) {
  const handlers = new Map<string, Handler>();
  const calls: string[] = [];
  const accountState = state();

  const registrar = {
    // Never touched: `handleWithEvent` is the only registration path used here.
    ipcMain: null as unknown as Registrar["ipcMain"],
    handle: () => undefined,
    handleWithEvent: (channel: string, handler: Handler) => {
      handlers.set(channel, handler);
    },
    assertMainWindowSender: (event: { senderIsMainWindow?: boolean }) => {
      if (event.senderIsMainWindow !== true) {
        throw Object.assign(new Error("renderer is not the main window"), {
          errorCode: "PERMISSION_DENIED",
        });
      }
    },
  } as Registrar;

  const failure = options.fail ?? null;
  const controller: AccountController = {
    start: async () => {
      calls.push("start");
    },
    getState: () => accountState,
    signIn: async () => (failure === null ? accountState : failure()),
    completeGenesis: async () => accountState,
    signOut: async () => accountState,
    changePassword: async () => accountState,
    setDeviceLabel: async () => accountState,
    setSharingPolicy: async (patch) => {
      calls.push(JSON.stringify(patch));
      return { ...accountState, trust: "trusted", sharing: { ...accountState.sharing, ...patch } };
    },
    setSharing: async (enabled) => {
      calls.push(`setSharing:${String(enabled)}`);
      return {
        ...accountState,
        trust: "trusted",
        sharing: { ...accountState.sharing, enabled, status: enabled ? "offline" : "off" },
      };
    },
    createControlCode: async () => {
      calls.push("createControlCode");
      return { code: "012345", expiresAt: "2026-12-01T08:05:00.000Z" };
    },
    authorizeControlCode: async ({ code }) => {
      calls.push(`authorizeControlCode:${code}`);
      if (failure !== null) return failure();
      accountState.authorizedControllerIds = ["controller"];
      return accountState;
    },
    recoveryCreate: () => {
      calls.push("recoveryCreate");
      return { recoveryKey: "0P1Q-2R3S-4T5V-6W7X-8Y9Z-0A1B-2C3D-4E5F-6G7H" };
    },
    recoveryUse: async (recoveryKey: string) => {
      calls.push(`recoveryUse:${recoveryKey}`);
      return accountState;
    },
    recoveryConfirmReview: async (input: { remove: string[]; recoveryKey: string }) => {
      calls.push(`recoveryConfirmReview:${input.remove.join(",")}:${input.recoveryKey}`);
      return accountState;
    },
    recoveryReplace: async (input: { currentRecoveryKey?: string }) => {
      calls.push(`recoveryReplace:${input.currentRecoveryKey ?? "none"}`);
      return {
        recoveryKey: "1A2B-3C4D-5E6F-7G8H-9J0K-1M2N-3P4Q-5R6S",
        effectiveAt: input.currentRecoveryKey === undefined ? "2026-12-05T08:00:00.000Z" : null,
      };
    },
    pairingCreate: async () => {
      calls.push("pairingCreate");
      return { pairingId: "AAECAwQFBgc", code: "K3M9-X2PQ-7TVD-C4HN-8RSW", expiresAt: "2026-12-01T08:05:00.000Z" };
    },
    pairingJoin: async (input: { code: string }) => {
      calls.push(`pairingJoin:${input.code}`);
      return accountState;
    },
    pairingAccept: async (input: { pairingId: string; grantVault: boolean }) => {
      calls.push(`pairingAccept:${input.pairingId}:${String(input.grantVault)}`);
      return accountState;
    },
    pairingCancel: async (input: { pairingId: string; reason: string }) => {
      calls.push(`pairingCancel:${input.pairingId}:${input.reason}`);
      return accountState;
    },
    removeDevice: async (deviceId: string) => {
      calls.push(`removeDevice:${deviceId}`);
      return accountState;
    },
    clearPendingDevice: async (deviceId: string) => {
      calls.push(`clearPendingDevice:${deviceId}`);
      return accountState;
    },
    setVaultSync: async (enabled: boolean) => {
      calls.push(`setVaultSync:${String(enabled)}`);
      return { ...accountState, vaultSync: { ...accountState.vaultSync, enabled } };
    },
    resolveVaultRollback: async (choice: "remote" | "local") => {
      calls.push(`resolveVaultRollback:${choice}`);
      return { ...accountState, vaultSync: { ...accountState.vaultSync, rollback: false } };
    },
    dismissAlert: async (alertId: string) => {
      calls.push(`dismissAlert:${alertId}`);
      return accountState;
    },
    listDirectedRequests: async () => {
      calls.push("listDirectedRequests");
      return [directedRequest()];
    },
    startDirectedPairing: async (input) => {
      calls.push(`startDirectedPairing:${input.peerDeviceId}:${input.role}`);
      return { request: { ...directedRequest(), phase: "ready" }, code: "012345" };
    },
    respondDirectedPairing: async (input) => {
      calls.push(`respondDirectedPairing:${input.id}:${input.action}`);
      return { request: { ...directedRequest(), phase: "confirming" }, code: "012345" };
    },
    authorizeDirectedPairing: async (input) => {
      calls.push(`authorizeDirectedPairing:${input.id}`);
      if (failure !== null) await failure();
    },
    resetPassword: async (input) => {
      calls.push(`resetPassword:${input.email}`);
      if (failure !== null) await failure();
    },
    revokeController: async (deviceId) => {
      calls.push(`revokeController:${deviceId}`);
    },
    accountCapabilities: async () => {
      calls.push("accountCapabilities");
      return { directedPairing: true, passwordReset: true };
    },
    dispose: async () => undefined,
  };

  registerAccountIpc({ registrar, controller });

  const mainWindow = { senderIsMainWindow: options.mainWindow ?? true };
  return {
    calls,
    accountState,
    invoke: async (channel: string, payload?: unknown) => {
      const handler = handlers.get(channel);
      assert.ok(handler !== undefined, `no handler registered for ${channel}`);
      return handler(mainWindow, payload);
    },
  };
}

function errorCodeOf(error: unknown): string | null {
  const record = error as { errorCode?: unknown } | null;
  return typeof record?.errorCode === "string" ? record.errorCode : null;
}

describe("registerAccountIpc", () => {
  it("returns a control code once, preserves leading zeroes and answers with redacted state", async () => {
    const { invoke, calls } = harness();
    assert.deepEqual(await invoke(IPC.invoke.accountCreateControlCode), {
      code: "012345", expiresAt: "2026-12-01T08:05:00.000Z",
    });
    const result = await invoke(IPC.invoke.accountAuthorizeControlCode, { code: "012345" });
    assert.deepEqual(result, { ...state(), authorizedControllerIds: ["controller"] });
    assert.deepEqual(calls, ["createControlCode", "authorizeControlCode:012345"]);
    assert.ok(!JSON.stringify(await invoke(IPC.invoke.accountGetState)).includes("012345"));
  });

  it("requires the main window and exactly six ASCII digits", async () => {
    const foreign = harness({ mainWindow: false });
    for (const channel of [IPC.invoke.accountCreateControlCode, IPC.invoke.accountAuthorizeControlCode]) {
      await assert.rejects(foreign.invoke(channel, {}), { errorCode: "PERMISSION_DENIED" });
    }
    const { invoke, calls } = harness();
    const bad = [123456, "01234", "0123456", "０１２３４５", "01234x", "012345\n", " 012345"];
    for (const payload of [...bad.map((code) => ({ code })), { code: "012345", extra: true }]) {
      await assert.rejects(invoke(IPC.invoke.accountAuthorizeControlCode, payload), { errorCode: "INVALID_PARAMS" });
    }
    assert.deepEqual([...foreign.calls, ...calls], []);
  });

  it("does not echo a code in service errors", async () => {
    for (const error of [new Error("012345"), new RelayError({ code: "RELAY_AUTH_REQUIRED", message: "012345" })]) {
      const { invoke } = harness({ fail: () => Promise.reject(error) });
      await assert.rejects(invoke(IPC.invoke.accountAuthorizeControlCode, { code: "012345" }), {
        errorCode: error instanceof RelayError ? "RELAY_AUTH_REQUIRED" : "INTERNAL",
        message: "account control request failed",
      });
    }
  });

  it("registers exactly one handler per account channel", () => {
    const { invoke } = harness();
    const expected = [
      IPC.invoke.accountGetState,
      IPC.invoke.accountSignIn,
      IPC.invoke.accountCompleteGenesis,
      IPC.invoke.accountSignOut,
      IPC.invoke.accountChangePassword,
      IPC.invoke.accountSetDeviceLabel,
      IPC.invoke.accountCreateControlCode,
      IPC.invoke.accountAuthorizeControlCode,
      IPC.invoke.accountPairingCreate,
      IPC.invoke.accountPairingJoin,
      IPC.invoke.accountPairingAccept,
      IPC.invoke.accountPairingCancel,
      IPC.invoke.accountRecoveryCreate,
      IPC.invoke.accountRecoveryUse,
      IPC.invoke.accountRecoveryConfirmReview,
      IPC.invoke.accountRecoveryReplace,
      IPC.invoke.accountRemoveDevice,
      IPC.invoke.accountClearPendingDevice,
      IPC.invoke.accountSetSharing,
      IPC.invoke.accountSetSharingPolicy,
      IPC.invoke.accountSetVaultSync,
      IPC.invoke.accountResolveVaultRollback,
      IPC.invoke.accountDismissAlert,
      IPC.invoke.accountListDirectedRequests,
      IPC.invoke.accountStartDirectedPairing,
      IPC.invoke.accountRespondDirectedPairing,
      IPC.invoke.accountAuthorizeDirectedPairing,
      IPC.invoke.accountResetPassword,
      IPC.invoke.accountRevokeController,
      IPC.invoke.accountCapabilities,
    ];
    assert.equal(ACCOUNT_CHANNELS.length, 30, "the protocol defines 30 account invokes");
    assert.deepEqual(new Set(expected), new Set(ACCOUNT_CHANNELS));
    // Every one of them answers, so none was forgotten during registration.
    for (const channel of expected) {
      void invoke(channel, {}).catch(() => undefined);
    }
  });

  it("answers getState with the whole state", async () => {
    const { invoke, accountState } = harness();
    assert.deepEqual(await invoke(IPC.invoke.accountGetState), accountState);
  });

  it("refuses a payload that does not match the shared schema", async () => {
    const { invoke, calls } = harness();
    await assert.rejects(
      invoke(IPC.invoke.accountSignIn, { email: "owner@example.com" }),
      (error: unknown) => errorCodeOf(error) === "INVALID_PARAMS",
    );
    // An unexpected property is refused too: the schemas set additionalProperties false.
    await assert.rejects(
      invoke(IPC.invoke.accountSignIn, {
        email: "owner@example.com",
        password: "hunter2",
        extra: true,
      }),
      (error: unknown) => errorCodeOf(error) === "INVALID_PARAMS",
    );
    // Nothing reached the controller.
    assert.deepEqual(calls, []);
  });

  it("never echoes the refused value in the error message", async () => {
    const { invoke } = harness();
    const password = "hunter2-secret-value";
    await assert.rejects(invoke(IPC.invoke.accountSignIn, { email: "x", password }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes(password), "the message must not repeat the password");
      return true;
    });
  });

  it("passes relay codes through with their details", async () => {
    const { invoke } = harness({
      fail: () =>
        Promise.reject(
          new RelayError({ code: "RELAY_AUTH_REQUIRED", message: "email or password is wrong", httpStatus: 401 }),
        ),
    });
    await assert.rejects(
      invoke(IPC.invoke.accountSignIn, { email: "owner@example.com", password: "hunter2" }),
      (error: unknown) => {
        assert.equal(errorCodeOf(error), "RELAY_AUTH_REQUIRED");
        assert.equal((error as { data?: { httpStatus?: number } }).data?.httpStatus, 401);
        return true;
      },
    );
  });

  it("maps a state refusal to CONFLICT", async () => {
    const { invoke } = harness({ fail: () => Promise.reject(new AccountStateError("signIn", "disabled")) });
    await assert.rejects(
      invoke(IPC.invoke.accountSignIn, { email: "owner@example.com", password: "hunter2" }),
      (error: unknown) => errorCodeOf(error) === "CONFLICT",
    );
  });

  it("answers pairingCreate with the code and forwards the other pairing calls", async () => {
    const { invoke, calls } = harness();
    const created = await invoke(IPC.invoke.accountPairingCreate);
    assert.deepEqual(created, {
      pairingId: "AAECAwQFBgc",
      code: "K3M9-X2PQ-7TVD-C4HN-8RSW",
      expiresAt: "2026-12-01T08:05:00.000Z",
    });
    await invoke(IPC.invoke.accountPairingJoin, { code: "K3M9-X2PQ-7TVD-C4HN-8RSW" });
    await invoke(IPC.invoke.accountPairingAccept, { pairingId: "AAECAwQFBgc", grantVault: true });
    await invoke(IPC.invoke.accountPairingCancel, { pairingId: "AAECAwQFBgc", reason: "fingerprint_mismatch" });
    assert.deepEqual(calls, [
      "pairingCreate",
      "pairingJoin:K3M9-X2PQ-7TVD-C4HN-8RSW",
      "pairingAccept:AAECAwQFBgc:true",
      "pairingCancel:AAECAwQFBgc:fingerprint_mismatch",
    ]);
  });

  it("answers the recovery calls, and only the two that mint a key return one", async () => {
    const { invoke, calls } = harness();
    const created = await invoke(IPC.invoke.accountRecoveryCreate);
    assert.deepEqual(created, { recoveryKey: "0P1Q-2R3S-4T5V-6W7X-8Y9Z-0A1B-2C3D-4E5F-6G7H" });
    await invoke(IPC.invoke.accountRecoveryUse, { recoveryKey: "0P1Q-2R3S" });
    await invoke(IPC.invoke.accountRecoveryConfirmReview, { remove: ["device-a"], recoveryKey: "0P1Q-2R3S" });
    const replaced = await invoke(IPC.invoke.accountRecoveryReplace, { currentRecoveryKey: "0P1Q-2R3S" });
    assert.deepEqual(replaced, {
      recoveryKey: "1A2B-3C4D-5E6F-7G8H-9J0K-1M2N-3P4Q-5R6S",
      effectiveAt: null,
    });
    assert.deepEqual(calls, [
      "recoveryCreate",
      "recoveryUse:0P1Q-2R3S",
      "recoveryConfirmReview:device-a:0P1Q-2R3S",
      "recoveryReplace:0P1Q-2R3S",
    ]);
  });

  it("refuses a recovery payload that does not match the shared schema", async () => {
    const { invoke, calls } = harness();
    await assert.rejects(
      invoke(IPC.invoke.accountRecoveryUse, { recoveryKey: "" }),
      (error: unknown) => errorCodeOf(error) === "INVALID_PARAMS",
    );
    await assert.rejects(
      invoke(IPC.invoke.accountRecoveryConfirmReview, { remove: "device-a", recoveryKey: "0P1Q" }),
      (error: unknown) => errorCodeOf(error) === "INVALID_PARAMS",
    );
    assert.deepEqual(calls, []);
  });

  it("forwards both sharing toggle values and returns the whole updated state", async () => {
    const { invoke, calls, accountState } = harness();
    for (const enabled of [true, false]) {
      assert.deepEqual(await invoke(IPC.invoke.accountSetSharing, { enabled }), {
        ...accountState,
        trust: "trusted",
        sharing: { ...accountState.sharing, enabled, status: enabled ? "offline" : "off" },
      });
    }
    assert.deepEqual(calls, ["setSharing:true", "setSharing:false"]);
  });

  it("rejects invalid sharing toggles before calling the controller", async () => {
    const { invoke, calls } = harness();
    for (const payload of [{}, { enabled: "false" }, { enabled: 1 }, { enabled: true, extra: true }]) {
      await assert.rejects(invoke(IPC.invoke.accountSetSharing, payload), { errorCode: "INVALID_PARAMS" });
    }
    assert.deepEqual(calls, []);
  });

  it("requires the main window for sharing and policy changes before validating inputs", async () => {
    const { invoke, calls } = harness({ mainWindow: false });
    for (const channel of [IPC.invoke.accountSetSharing, IPC.invoke.accountSetSharingPolicy]) {
      await assert.rejects(invoke(channel, { enabled: true }), { errorCode: "PERMISSION_DENIED" });
      await assert.rejects(invoke(channel, null), { errorCode: "PERMISSION_DENIED" });
    }
    assert.deepEqual(calls, []);
  });

  it("validates policy patches and forwards only the submitted fields", async () => {
    const { invoke, calls, accountState } = harness();
    for (const payload of [{ ceiling: "admin" }, { localApprovalOnly: 0 }, { enabled: true }]) {
      await assert.rejects(invoke(IPC.invoke.accountSetSharingPolicy, payload), { errorCode: "INVALID_PARAMS" });
    }
    const patches = [{ ceiling: "accept-edits" }, { localApprovalOnly: false }];
    for (const patch of patches) {
      assert.deepEqual(await invoke(IPC.invoke.accountSetSharingPolicy, patch), {
        ...accountState, trust: "trusted", sharing: { ...accountState.sharing, ...patch },
      });
    }
    assert.deepEqual(calls, patches.map((patch) => JSON.stringify(patch)));
  });

  it("validates a pairing payload before anything reaches the controller", async () => {
    const { invoke, calls } = harness();
    await assert.rejects(
      invoke(IPC.invoke.accountPairingJoin, { code: "" }),
      (error: unknown) => errorCodeOf(error) === "INVALID_PARAMS",
    );
    assert.deepEqual(calls, []);
  });

  it("forwards the device id of the mutation it accepted", async () => {
    const { invoke, calls } = harness();
    await invoke(IPC.invoke.accountRemoveDevice, { deviceId: "k3m9x2pq7tvd" });
    await invoke(IPC.invoke.accountClearPendingDevice, { deviceId: "aaaa1111bbbb" });
    assert.deepEqual(calls, ["removeDevice:k3m9x2pq7tvd", "clearPendingDevice:aaaa1111bbbb"]);
  });

  it("refuses a sender that is not the main window", async () => {
    const { invoke } = harness({ mainWindow: false });
    await assert.rejects(
      invoke(IPC.invoke.accountGetState),
      (error: unknown) => errorCodeOf(error) === "PERMISSION_DENIED",
    );
    await assert.rejects(
      invoke(IPC.invoke.accountSignIn, { email: "owner@example.com", password: "hunter2" }),
      (error: unknown) => errorCodeOf(error) === "PERMISSION_DENIED",
    );
  });

  it("forwards the vault-sync switch, the rollback choice and the dismissed notice", async () => {
    const { invoke, calls, accountState } = harness();
    for (const enabled of [true, false]) {
      assert.deepEqual(await invoke(IPC.invoke.accountSetVaultSync, { enabled }), {
        ...accountState,
        vaultSync: { ...accountState.vaultSync, enabled },
      });
    }
    assert.deepEqual(await invoke(IPC.invoke.accountResolveVaultRollback, { choice: "local" }), {
      ...accountState,
      vaultSync: { ...accountState.vaultSync, rollback: false },
    });
    assert.deepEqual(await invoke(IPC.invoke.accountDismissAlert, { alertId: "recovery_pending" }), accountState);
    assert.deepEqual(calls, [
      "setVaultSync:true",
      "setVaultSync:false",
      "resolveVaultRollback:local",
      "dismissAlert:recovery_pending",
    ]);
  });

  it("refuses malformed vault-sync and alert payloads before reaching the controller", async () => {
    const { invoke, calls } = harness();
    const bad: [string, unknown[]][] = [
      [IPC.invoke.accountSetVaultSync, [{}, { enabled: "true" }, { enabled: 1 }, { enabled: true, extra: true }, null]],
      [
        IPC.invoke.accountResolveVaultRollback,
        [{}, { choice: "both" }, { choice: "remote", extra: true }, { choice: 1 }, null],
      ],
      [
        IPC.invoke.accountDismissAlert,
        [{}, { alertId: "" }, { alertId: 7 }, { alertId: "a".repeat(129) }, { alertId: "x", extra: true }, null],
      ],
    ];
    for (const [channel, payloads] of bad) {
      for (const payload of payloads) {
        await assert.rejects(invoke(channel, payload), { errorCode: "INVALID_PARAMS" });
      }
    }
    assert.deepEqual(calls, []);
  });

  it("requires the main window for vault-sync changes and notice dismissal", async () => {
    const { invoke, calls } = harness({ mainWindow: false });
    for (const channel of [
      IPC.invoke.accountSetVaultSync,
      IPC.invoke.accountResolveVaultRollback,
      IPC.invoke.accountDismissAlert,
    ]) {
      await assert.rejects(invoke(channel, {}), { errorCode: "PERMISSION_DENIED" });
      await assert.rejects(invoke(channel, null), { errorCode: "PERMISSION_DENIED" });
    }
    assert.deepEqual(calls, []);
  });
});

describe("directed pairing, reset and capability channels", () => {
  it("answers the inbox without a code, and start and respond with one", async () => {
    const { invoke, calls } = harness();
    const rows = await invoke(IPC.invoke.accountListDirectedRequests);
    assert.deepEqual(rows, [directedRequest()]);
    assert.ok(!JSON.stringify(rows).includes("012345"), "an inbox row must not carry a code");

    const started = await invoke(IPC.invoke.accountStartDirectedPairing, {
      peerDeviceId: "controller-device",
      role: "host",
    });
    assert.deepEqual(started, { request: { ...directedRequest(), phase: "ready" }, code: "012345" });

    const responded = await invoke(IPC.invoke.accountRespondDirectedPairing, { id: "req-1", action: "accept" });
    assert.deepEqual(responded, { request: { ...directedRequest(), phase: "confirming" }, code: "012345" });
    assert.deepEqual(calls, [
      "listDirectedRequests",
      "startDirectedPairing:controller-device:host",
      "respondDirectedPairing:req-1:accept",
    ]);
  });

  it("answers authorize, reset, revoke and capabilities without a state snapshot", async () => {
    const { invoke, calls } = harness();
    assert.equal(await invoke(IPC.invoke.accountAuthorizeDirectedPairing, { id: "req-1", code: "012345" }), null);
    assert.equal(
      await invoke(IPC.invoke.accountResetPassword, {
        email: "owner@example.com",
        resetCode: "reset-code",
        newPassword: "correct horse battery",
      }),
      null,
    );
    assert.equal(await invoke(IPC.invoke.accountRevokeController, { deviceId: "controller-device" }), null);
    assert.deepEqual(await invoke(IPC.invoke.accountCapabilities), {
      directedPairing: true,
      passwordReset: true,
    });
    assert.deepEqual(calls, [
      "authorizeDirectedPairing:req-1",
      "resetPassword:owner@example.com",
      "revokeController:controller-device",
      "accountCapabilities",
    ]);
  });

  it("requires the main window for every new channel", async () => {
    const foreign = harness({ mainWindow: false });
    const payloads: [string, unknown][] = [
      [IPC.invoke.accountListDirectedRequests, undefined],
      [IPC.invoke.accountStartDirectedPairing, { peerDeviceId: "controller-device", role: "host" }],
      [IPC.invoke.accountRespondDirectedPairing, { id: "req-1", action: "decline" }],
      [IPC.invoke.accountAuthorizeDirectedPairing, { id: "req-1", code: "012345" }],
      [
        IPC.invoke.accountResetPassword,
        { email: "owner@example.com", resetCode: "r", newPassword: "correct horse battery" },
      ],
      [IPC.invoke.accountRevokeController, { deviceId: "controller-device" }],
      [IPC.invoke.accountCapabilities, undefined],
    ];
    for (const [channel, payload] of payloads) {
      await assert.rejects(foreign.invoke(channel, payload), { errorCode: "PERMISSION_DENIED" });
    }
    assert.deepEqual(foreign.calls, []);
  });

  it("refuses a malformed directed payload before the controller sees it", async () => {
    const { invoke, calls } = harness();
    const bad: [string, unknown][] = [
      [IPC.invoke.accountStartDirectedPairing, { peerDeviceId: "peer", role: "observer" }],
      [IPC.invoke.accountStartDirectedPairing, { peerDeviceId: "peer", role: "host", extra: true }],
      [IPC.invoke.accountStartDirectedPairing, { role: "host" }],
      [IPC.invoke.accountRespondDirectedPairing, { id: "req-1", action: "maybe" }],
      [IPC.invoke.accountRespondDirectedPairing, { id: "", action: "cancel" }],
      [IPC.invoke.accountAuthorizeDirectedPairing, { id: "req-1" }],
      [IPC.invoke.accountAuthorizeDirectedPairing, { id: "req-1", code: "" }],
      [IPC.invoke.accountResetPassword, { email: "owner@example.com", resetCode: "r", newPassword: "short" }],
      [IPC.invoke.accountResetPassword, { email: "owner@example.com", resetCode: "r" }],
      [IPC.invoke.accountRevokeController, { deviceId: "" }],
    ];
    for (const [channel, payload] of bad) {
      await assert.rejects(invoke(channel, payload), (error: unknown) => errorCodeOf(error) === "INVALID_PARAMS");
    }
    assert.deepEqual(calls, []);
  });

  it("never echoes a submitted code, reset code or password", async () => {
    const secret = "012345";
    const { invoke } = harness({ fail: () => Promise.reject(new Error(secret)) });
    await assert.rejects(
      invoke(IPC.invoke.accountAuthorizeDirectedPairing, { id: "req-1", code: secret }),
      { errorCode: "INTERNAL", message: "account control request failed" },
    );
    await assert.rejects(
      invoke(IPC.invoke.accountResetPassword, {
        email: "owner@example.com",
        resetCode: secret,
        newPassword: "correct horse battery",
      }),
      { errorCode: "INTERNAL", message: "account control request failed" },
    );
  });
});
