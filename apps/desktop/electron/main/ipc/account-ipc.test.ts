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
    recoveryCreate: () => {
      calls.push("recoveryCreate");
      return { recoveryKey: "0P1Q-2R3S-4T5V-6W7X-8Y9Z-0A1B-2C3D-4E5F-6G7H" };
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
  it("registers exactly one handler per account channel", () => {
    const { invoke } = harness();
    const expected = [
      IPC.invoke.accountGetState,
      IPC.invoke.accountSignIn,
      IPC.invoke.accountCompleteGenesis,
      IPC.invoke.accountSignOut,
      IPC.invoke.accountChangePassword,
      IPC.invoke.accountSetDeviceLabel,
      IPC.invoke.accountPairingCreate,
      IPC.invoke.accountPairingJoin,
      IPC.invoke.accountPairingAccept,
      IPC.invoke.accountPairingCancel,
      IPC.invoke.accountRemoveDevice,
      IPC.invoke.accountClearPendingDevice,
      IPC.invoke.accountSetSharing,
      IPC.invoke.accountSetSharingPolicy,
    ];
    assert.equal(ACCOUNT_CHANNELS.length, 14, "the protocol defines 14 account invokes");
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

  it("rejects the sharing actions the account client does not implement yet", async () => {
    const { invoke } = harness();
    const unimplemented: [string, unknown][] = [
      [IPC.invoke.accountSetSharing, { enabled: true }],
      [IPC.invoke.accountSetSharingPolicy, { ceiling: "ask" }],
    ];
    for (const [channel, payload] of unimplemented) {
      await assert.rejects(
        invoke(channel, payload),
        (error: unknown) => errorCodeOf(error) === "RELAY_CLIENT_UNSUPPORTED",
        `${channel} must reject as unsupported`,
      );
    }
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
});
