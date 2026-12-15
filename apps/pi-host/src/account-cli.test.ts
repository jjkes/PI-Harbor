import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";

import { type AccountSnapshot, AccountStateError, type SignInInput, openTokens, sealTokens } from "@pi-harbor/relay-client/account";
import { fingerprintOf, type TrustState } from "@pi-harbor/relay-client/protocol";
import type { DeviceDescriptor } from "@pi-harbor/shared/relay";

import { accountInvocationArgv } from "./account-argv.js";
import {
  AccountCliError,
  type AccountCliService,
  type AccountHostRpc,
  type CliStdin,
  hostCoreSecretProtector,
  parseAccountCommand,
  redact,
  runAccountCli,
} from "./account-cli.js";

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const SELF_DEVICE = "k3m9x2pq7tvd1qrst2vwx3y4z1";
const PEER_DEVICE = "b7n2w4yz6c8e0r3t5v9x1m2k4z";
const PENDING_DEVICE = "c4d5e6f7g8h9j0k1m2n3p4q5r6";
const ACCOUNT_ID = "B".repeat(22);
const GENESIS_HASH = "A".repeat(43);
const HEAD_HASH = "A".repeat(42) + "E";
const HOST_ID = "host_pihost0001";

function descriptor(overrides: Partial<DeviceDescriptor> & { deviceId: string }): DeviceDescriptor {
  return {
    label: `label-${overrides.deviceId.slice(0, 4)}`,
    platform: "linux",
    signPub: "C".repeat(43),
    noisePub: "D".repeat(43),
    wrapPub: "E".repeat(43),
    hostId: HOST_ID,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function trustState(): TrustState {
  return {
    account: ACCOUNT_ID,
    genesisHash: GENESIS_HASH,
    headSeq: 3,
    headHash: HEAD_HASH,
    devices: new Map([
      [
        SELF_DEVICE,
        {
          descriptor: descriptor({ deviceId: SELF_DEVICE, label: "pi-host box" }),
          vaultAccess: true,
          via: "genesis" as const,
          addedSeq: 1,
          lastSignedSeq: 1,
        },
      ],
      [
        PEER_DEVICE,
        {
          descriptor: descriptor({ deviceId: PEER_DEVICE, label: "laptop", platform: "darwin", hostId: null, wrapPub: null }),
          vaultAccess: false,
          via: "pairing" as const,
          addedSeq: 2,
          lastSignedSeq: 2,
        },
      ],
    ]),
    everSeen: new Set([SELF_DEVICE, PEER_DEVICE]),
    recovery: { active: { signPub: "F".repeat(43), wrapPub: "G".repeat(43) } },
  };
}

function fakeSnapshot(overrides: Partial<AccountSnapshot> = {}): AccountSnapshot {
  return {
    state: "trusted",
    disabledReason: null,
    accountId: ACCOUNT_ID,
    email: "owner@example.test",
    deviceId: SELF_DEVICE,
    deviceLabel: "pi-host box",
    platform: "linux",
    hostId: HOST_ID,
    genesisHash: GENESIS_HASH,
    head: { seq: 3, headHash: HEAD_HASH },
    secretProtection: "fallback",
    trust: trustState(),
    hosts: [],
    pendingDevices: [
      {
        deviceId: PENDING_DEVICE,
        label: "new-phone",
        platform: "android",
        createdAt: "2026-12-02T00:00:00.000Z",
        lastSeenAt: null,
      },
    ],
    withdrawals: [],
    sharingEnabled: false,
    relayReachable: null,
    devicePresence: new Map(),
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Fakes                                                                      */
/* -------------------------------------------------------------------------- */

class FakeService implements AccountCliService {
  snapshot: AccountSnapshot;
  readonly calls: string[] = [];
  readonly signedIn: SignInInput[] = [];
  readonly joined: string[] = [];
  pairingState: { state: string } | null = null;
  startError: Error | null = null;
  signInError: Error | null = null;
  setSharingError: Error | null = null;
  onSignIn: ((input: SignInInput) => void) | null = null;
  onJoin: ((code: string) => void) | null = null;
  disposed = false;

  readonly pairing = {
    join: async (code: string): Promise<void> => {
      this.calls.push("join");
      this.joined.push(code);
      this.onJoin?.(code);
    },
    snapshot: (): { readonly state: string } | null => this.pairingState,
  };

  constructor(snapshot: AccountSnapshot = fakeSnapshot()) {
    this.snapshot = snapshot;
  }

  async start(): Promise<void> {
    this.calls.push("start");
    if (this.startError) throw this.startError;
  }

  async dispose(): Promise<void> {
    this.calls.push("dispose");
    this.disposed = true;
  }

  getSnapshot(): AccountSnapshot {
    return this.snapshot;
  }

  async signIn(input: SignInInput): Promise<void> {
    this.calls.push("signIn");
    this.signedIn.push(input);
    if (this.signInError) throw this.signInError;
    this.onSignIn?.(input);
  }

  async completeGenesis(input: { includeRecovery: boolean }): Promise<void> {
    this.calls.push(`completeGenesis:${String(input.includeRecovery)}`);
    this.snapshot = { ...this.snapshot, state: "trusted", trust: trustState(), genesisHash: GENESIS_HASH };
  }

  async signOut(): Promise<void> {
    this.calls.push("signOut");
    this.snapshot = { ...this.snapshot, state: "signedOut", trust: null, sharingEnabled: false };
  }

  async setSharing(enabled: boolean): Promise<void> {
    this.calls.push(`setSharing:${String(enabled)}`);
    if (this.setSharingError) throw this.setSharingError;
    this.snapshot = { ...this.snapshot, sharingEnabled: enabled };
  }
}

class FakeHost implements AccountHostRpc {
  readonly calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  readonly secrets = new Map<string, string>();
  getState: unknown = {
    configured: true,
    enabled: true,
    paused: false,
    locked: false,
    status: "idle",
    backend: "account",
    // Extra fields the CLI must not copy into its summary.
    accessToken: "tok-must-not-appear",
    account: {
      vaultId: "vault-1",
      generation: 2,
      authRequired: false,
      credentialsExpiring: false,
      secret: "vault-key-must-not-appear",
    },
  };
  getStateError: Error | null = null;
  clearError: Error | null = null;
  disposed = false;

  async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, ...(params === undefined ? {} : { params }) });
    switch (method) {
      case "configSync.getState":
        if (this.getStateError) throw this.getStateError;
        return this.getState as T;
      case "configSync.account.clear":
        if (this.clearError) throw this.clearError;
        return {} as unknown as T;
      case "secrets.set":
        this.secrets.set(String(params?.secretRef), String(params?.value));
        return { ok: true, backend: "file_fallback" } as unknown as T;
      case "secrets.getForRuntime":
        return { value: this.secrets.get(String(params?.secretRef)) ?? null } as unknown as T;
      default:
        throw new Error(`unexpected host RPC: ${method}`);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const BASE_ENV: NodeJS.ProcessEnv = {
  PI_HOST_RELAY_ORIGIN: "https://relay.example",
  PI_HOST_CORE_BIN: process.execPath,
};

function fakeStdin(text = ""): CliStdin {
  // Non-TTY stream: `isTTY` is absent, so the hidden prompt is never used.
  return Readable.from([text]) as unknown as CliStdin;
}

type RunOptions = {
  service?: FakeService;
  host?: FakeHost;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  promptPassword?: (label: string) => Promise<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

async function run(argv: string[], options: RunOptions = {}) {
  const service = options.service ?? new FakeService();
  const host = options.host ?? new FakeHost();
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runAccountCli(argv, {
    io: {
      stdout: { write: (chunk: string) => stdout.push(chunk) },
      stderr: { write: (chunk: string) => stderr.push(chunk) },
      stdin: fakeStdin(options.stdin ?? ""),
      env: { ...BASE_ENV, ...options.env },
    },
    connectHost: async () => host,
    openService: async () => ({ service, dispose: async () => { await service.dispose(); } }),
    ...(options.promptPassword === undefined ? {} : { promptPassword: options.promptPassword }),
    now: options.now ?? (() => 0),
    sleep: options.sleep ?? (async () => undefined),
  });
  const out = stdout.join("");
  const err = stderr.join("");
  const result = out.startsWith("PI_HOST_ACCOUNT ") ? parseStdout(out) : {};
  const failure = err.trim().length > 0 ? parseStderr(err) : { level: "", message: "", data: {} };
  return { exitCode, service, host, stdout: out, stderr: err, result, failure };
}

function parseStdout(stdout: string): Record<string, unknown> {
  const line = stdout.trim();
  expect(line.startsWith("PI_HOST_ACCOUNT ")).toBe(true);
  expect(stdout.endsWith("\n")).toBe(true);
  return JSON.parse(line.slice("PI_HOST_ACCOUNT ".length)) as Record<string, unknown>;
}

function parseStderr(stderr: string): { level: string; message: string; data: Record<string, unknown> } {
  const lines = stderr.trim().split("\n").filter((entry) => entry.length > 0);
  const last = lines.at(-1);
  expect(last).toBeDefined();
  return JSON.parse(last!) as { level: string; message: string; data: Record<string, unknown> };
}

/* -------------------------------------------------------------------------- */
/* Parsing                                                                    */
/* -------------------------------------------------------------------------- */

describe("parseAccountCommand", () => {
  it("recognises the account branch before or after global flags", () => {
    expect(accountInvocationArgv(["account", "status"])).toEqual(["status"]);
    expect(accountInvocationArgv(["--data-dir", "/data/x", "account", "status", "--wait-ms", "0"])).toEqual([
      "--data-dir",
      "/data/x",
      "status",
      "--wait-ms",
      "0",
    ]);
    // A data directory literally named `account` is a value, not the subcommand.
    expect(accountInvocationArgv(["--data-dir", "account", "status"])).toBeNull();
    expect(accountInvocationArgv(["status"])).toBeNull();
    expect(accountInvocationArgv(["--pair"])).toBeNull();
  });

  it("parses every subcommand shape", () => {
    expect(parseAccountCommand(["login", "owner@example.test"])).toMatchObject({
      kind: "login",
      email: "owner@example.test",
      setupCode: null,
      passwordStdin: false,
    });
    expect(
      parseAccountCommand(["login", "owner@example.test", "--setup-code", "ABC", "--password-stdin", "--label", "box"]),
    ).toMatchObject({ kind: "login", setupCode: "ABC", passwordStdin: true, options: { deviceLabel: "box" } });
    expect(parseAccountCommand(["logout"])).toMatchObject({ kind: "logout" });
    expect(parseAccountCommand(["status", "--relay", "https://relay.example"])).toMatchObject({
      kind: "status",
      waitMs: null,
      options: { relay: "https://relay.example" },
    });
    expect(parseAccountCommand(["pair", "--code", "PAIR-CODE-0001", "--wait-ms", "5000"])).toMatchObject({
      kind: "pair",
      code: "PAIR-CODE-0001",
      waitMs: 5000,
    });
    expect(parseAccountCommand(["share", "on"])).toMatchObject({ kind: "share", enabled: true });
    expect(parseAccountCommand(["share", "off"])).toMatchObject({ kind: "share", enabled: false });
    expect(parseAccountCommand(["devices", "--wait-ms=250"])).toMatchObject({ kind: "devices", waitMs: 250 });
    expect(parseAccountCommand(["status", "--help"])).toEqual({ kind: "help" });
  });

  it("rejects malformed arguments with INVALID_ARGUMENT", () => {
    const cases: string[][] = [
      [],
      ["explode"],
      ["login"],
      ["login", "a@b", "extra"],
      ["login", "a@b", "--code", "x"],
      ["pair"],
      ["pair", "--code"],
      ["pair", "--code", "x", "extra"],
      ["share"],
      ["share", "maybe"],
      ["status", "--wait-ms", "-1"],
      ["status", "--wait-ms", "soon"],
      ["status", "--unknown"],
      ["logout", "extra"],
      ["--password-stdin=yes", "login", "a@b"],
    ];
    for (const argv of cases) {
      expect(() => parseAccountCommand(argv), argv.join(" ")).toThrowError(AccountCliError);
      try {
        parseAccountCommand(argv);
      } catch (error) {
        expect((error as AccountCliError).code).toBe("INVALID_ARGUMENT");
      }
    }
  });

  it("does not echo a mistyped command token in the error message", () => {
    try {
      parseAccountCommand(["secret-looking-token"]);
      expect.unreachable();
    } catch (error) {
      expect((error as AccountCliError).message).not.toContain("secret-looking-token");
    }
  });
});

/* -------------------------------------------------------------------------- */
/* status / devices                                                           */
/* -------------------------------------------------------------------------- */

describe("status", () => {
  it("prints the account and configSync summaries without secret fields", async () => {
    const presence = new Map([[PEER_DEVICE, { online: true, sharing: true }]]);
    const service = new FakeService(
      fakeSnapshot({
        sharingEnabled: true,
        relayReachable: true,
        devicePresence: presence,
      }),
    );
    const { exitCode, result, stderr, service: used, host } = await run(["status", "--wait-ms", "0"], { service });
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(result).toMatchObject({
      command: "status",
      ok: true,
      state: "trusted",
      email: "owner@example.test",
      sharingEnabled: true,
      deviceCount: 2,
      pendingDeviceCount: 1,
      secretProtection: "fallback",
      trust: { headSeq: 3, deviceCount: 2, recoveryActive: true, recoveryPending: false, vaultGeneration: null },
      configSync: {
        ok: true,
        configured: true,
        enabled: true,
        paused: false,
        locked: false,
        status: "idle",
        backend: "account",
        account: {
          vaultId: "vault-1",
          generation: 2,
          authRequired: false,
          credentialsExpiring: false,
          rotation: false,
          rollback: false,
          fork: false,
        },
      },
    });
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain("tok-must-not-appear");
    expect(encoded).not.toContain("vault-key-must-not-appear");
    expect(encoded).not.toContain('"accessToken"');
    expect(encoded).not.toContain('"secret"');
    expect(host.calls.map((call) => call.method)).toEqual(["configSync.getState"]);
    expect(used.calls).toEqual(["start", "dispose"]);
  });

  it("keeps the account summary when configSync.getState fails", async () => {
    const host = new FakeHost();
    host.getStateError = Object.assign(new Error("host-core is busy"), { errorCode: "HOST_UNAVAILABLE" });
    const { exitCode, result } = await run(["status", "--wait-ms", "0"], { host });
    expect(exitCode).toBe(0);
    expect(result).toMatchObject({
      state: "trusted",
      configSync: { ok: false, error: { code: "HOST_UNAVAILABLE", message: "host-core is busy" } },
    });
  });

  it("waits for the link to report reachability before summarising", async () => {
    const clock = { at: 0 };
    let snapshots = 0;
    const service = new FakeService();
    const original = service.getSnapshot.bind(service);
    service.getSnapshot = () => {
      snapshots += 1;
      // Ready on the second poll.
      return snapshots >= 2 ? { ...original(), relayReachable: true } : original();
    };
    const { exitCode, result } = await run(["status", "--wait-ms", "800"], {
      service,
      now: () => clock.at,
      sleep: async (ms) => {
        clock.at += ms;
      },
    });
    expect(exitCode).toBe(0);
    expect(result.relayReachable).toBe(true);
    expect(clock.at).toBeGreaterThan(0);
    expect(clock.at).toBeLessThanOrEqual(800);
  });
});

describe("devices", () => {
  it("lists trusted devices with self flag, fingerprint, access and presence", async () => {
    const service = new FakeService(
      fakeSnapshot({
        relayReachable: true,
        devicePresence: new Map([[PEER_DEVICE, { online: true, sharing: true }]]),
      }),
    );
    const { exitCode, result } = await run(["devices", "--wait-ms", "0"], { service });
    expect(exitCode).toBe(0);
    const devices = result.devices as Array<Record<string, unknown>>;
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({
      deviceId: SELF_DEVICE,
      self: true,
      fingerprint: fingerprintOf(SELF_DEVICE),
      label: "pi-host box",
      platform: "linux",
      hostId: HOST_ID,
      vaultAccess: true,
      via: "genesis",
      online: true,
    });
    expect(devices[1]).toMatchObject({
      deviceId: PEER_DEVICE,
      self: false,
      fingerprint: fingerprintOf(PEER_DEVICE),
      label: "laptop",
      platform: "darwin",
      hostId: null,
      vaultAccess: false,
      via: "pairing",
      online: true,
      sharing: true,
    });
    const pending = result.pending as Array<Record<string, unknown>>;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ deviceId: PENDING_DEVICE, label: "new-phone", platform: "android" });
    expect(pending[0]!.fingerprint).toBe(fingerprintOf(PENDING_DEVICE));
    expect(JSON.stringify(result)).not.toContain("signPub");
  });

  it("reports unknown online state when the link never reported presence", async () => {
    const { exitCode, result } = await run(["devices", "--wait-ms", "0"]);
    expect(exitCode).toBe(0);
    const devices = result.devices as Array<Record<string, unknown>>;
    expect(devices.every((row) => row.online === null)).toBe(true);
    expect(result.relayReachable).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* share                                                                      */
/* -------------------------------------------------------------------------- */

describe("share", () => {
  it("turns sharing on and off through AccountService.setSharing", async () => {
    const on = await run(["share", "on"]);
    expect(on.exitCode).toBe(0);
    expect(on.service.calls).toContain("setSharing:true");
    expect(on.result).toMatchObject({ command: "share", sharingEnabled: true });

    const off = await run(["share", "off"]);
    expect(off.exitCode).toBe(0);
    expect(off.service.calls).toContain("setSharing:false");
    expect(off.result).toMatchObject({ command: "share", sharingEnabled: false });
  });

  it("maps a state refusal to ACCOUNT_STATE with a non-zero exit code", async () => {
    const service = new FakeService(fakeSnapshot({ state: "pendingPairing", trust: null }));
    service.setSharingError = new AccountStateError("setSharing", "pendingPairing");
    const { exitCode, stderr, stdout } = await run(["share", "on"], { service });
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(parseStderr(stderr)).toMatchObject({
      level: "error",
      data: { command: "share", code: "ACCOUNT_STATE", state: "pendingPairing", message: "setSharing is not available in state pendingPairing" },
    });
  });
});

/* -------------------------------------------------------------------------- */
/* login                                                                      */
/* -------------------------------------------------------------------------- */

describe("login", () => {
  it("reads the password from the environment and never prints it", async () => {
    const service = new FakeService(fakeSnapshot({ state: "signedOut", email: null, trust: null }));
    service.onSignIn = (input) => {
      service.snapshot = fakeSnapshot({ state: "trusted", email: input.email });
    };
    const { exitCode, service: used, stdout, stderr, result } = await run(["login", "owner@example.test"], {
      service,
      env: { PI_HOST_ACCOUNT_PASSWORD: "pw-from-env-secret" },
    });
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(used.signedIn).toEqual([{ email: "owner@example.test", password: "pw-from-env-secret" }]);
    expect(used.calls).toEqual(["start", "signIn", "dispose"]);
    expect(result).toMatchObject({
      command: "login",
      ok: true,
      state: "trusted",
      email: "owner@example.test",
      genesisCompleted: false,
      nextStep: null,
    });
    expect(stdout).not.toContain("pw-from-env-secret");
    expect(JSON.stringify(result)).not.toContain("password");
  });

  it("passes --setup-code and completes genesis for a fresh account", async () => {
    const service = new FakeService(fakeSnapshot({ state: "signedOut", email: null, trust: null }));
    service.onSignIn = () => {
      service.snapshot = fakeSnapshot({ state: "genesisPending", email: "owner@example.test", trust: null });
    };
    const { exitCode, service: used, result } = await run(
      ["login", "owner@example.test", "--setup-code", "SETUP-CODE-1"],
      { service, env: { PI_HOST_ACCOUNT_PASSWORD: "pw-env-secret" } },
    );
    expect(exitCode).toBe(0);
    expect(used.signedIn).toEqual([
      { email: "owner@example.test", password: "pw-env-secret", setupCode: "SETUP-CODE-1" },
    ]);
    expect(used.calls).toEqual(["start", "signIn", "completeGenesis:false", "dispose"]);
    expect(result).toMatchObject({ genesisCompleted: true, state: "trusted" });
    expect(JSON.stringify(result)).not.toContain("SETUP-CODE-1");
  });

  it("reads the password from stdin with --password-stdin", async () => {
    const service = new FakeService(fakeSnapshot({ state: "signedOut", email: null, trust: null }));
    service.onSignIn = () => {
      service.snapshot = fakeSnapshot({ state: "pendingPairing", trust: null });
    };
    const { exitCode, service: used, result } = await run(
      ["login", "owner@example.test", "--password-stdin"],
      { service, stdin: "pw-from-stdin\r\nignored-second-line\n" },
    );
    expect(exitCode).toBe(0);
    expect(used.signedIn[0]?.password).toBe("pw-from-stdin");
    expect(result).toMatchObject({ state: "pendingPairing", nextStep: "pair --code <code shown on a trusted device>" });
  });

  it("uses the injected hidden prompt when no environment or stdin password exists", async () => {
    const service = new FakeService(fakeSnapshot({ state: "signedOut", email: null, trust: null }));
    const labels: string[] = [];
    const { exitCode, service: used } = await run(["login", "owner@example.test"], {
      service,
      promptPassword: async (label) => {
        labels.push(label);
        return "pw-prompted-secret";
      },
    });
    expect(exitCode).toBe(0);
    expect(labels).toHaveLength(1);
    expect(used.signedIn[0]?.password).toBe("pw-prompted-secret");
  });

  it("fails with PASSWORD_REQUIRED when there is no password source", async () => {
    const { exitCode, stderr, stdout, service } = await run(["login", "owner@example.test"]);
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(parseStderr(stderr)).toMatchObject({ data: { command: "login", code: "PASSWORD_REQUIRED" } });
    expect(service.signedIn).toEqual([]);
  });

  it("redacts the password when an error message echoes it", async () => {
    const service = new FakeService(fakeSnapshot({ state: "signedOut", email: null, trust: null }));
    service.signInError = new Error("relay rejected password pw-echo-secret");
    const { exitCode, stderr, stdout } = await run(["login", "owner@example.test"], {
      service,
      env: { PI_HOST_ACCOUNT_PASSWORD: "pw-echo-secret" },
    });
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).not.toContain("pw-echo-secret");
    expect(stderr).toContain("[redacted]");
    expect(parseStderr(stderr)).toMatchObject({
      data: { command: "login", code: "INTERNAL", message: "relay rejected password [redacted]" },
    });
  });
});

/* -------------------------------------------------------------------------- */
/* logout                                                                     */
/* -------------------------------------------------------------------------- */

describe("logout", () => {
  it("signs out first and then clears the host-core account namespace", async () => {
    const order: string[] = [];
    const service = new FakeService();
    const host = new FakeHost();
    const originalSignOut = service.signOut.bind(service);
    service.signOut = async () => {
      order.push("signOut");
      await originalSignOut();
    };
    const originalCall = host.call.bind(host);
    host.call = async <T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> => {
      order.push(`host:${method}`);
      return originalCall<T>(method, params);
    };
    const { exitCode, result, service: used } = await run(["logout"], { service, host });
    expect(exitCode).toBe(0);
    expect(order).toEqual(["signOut", "host:configSync.account.clear"]);
    expect(used.calls).toEqual(["start", "signOut", "dispose"]);
    expect(host.calls).toEqual([{ method: "configSync.account.clear", params: { scope: "signOut" } }]);
    expect(result).toMatchObject({
      command: "logout",
      ok: true,
      state: "signedOut",
      previousState: "trusted",
      configSync: { cleared: true, scope: "signOut" },
    });
  });

  it("reports LOGOUT_INCOMPLETE when host-core refuses the clear", async () => {
    const host = new FakeHost();
    host.clearError = new Error("config sync lock is held");
    const { exitCode, stderr, stdout, service } = await run(["logout"], { host });
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(service.calls).toContain("signOut");
    const failure = parseStderr(stderr);
    expect(failure.data).toMatchObject({
      command: "logout",
      code: "LOGOUT_INCOMPLETE",
      details: {
        signedOut: true,
        state: "signedOut",
        hostError: { code: "INTERNAL", message: "config sync lock is held" },
      },
    });
  });
});

/* -------------------------------------------------------------------------- */
/* pair                                                                       */
/* -------------------------------------------------------------------------- */

describe("pair", () => {
  it("joins the mailbox and reports the trusted state once accepted", async () => {
    const service = new FakeService(fakeSnapshot({ state: "pendingPairing", trust: null }));
    service.onJoin = () => {
      service.pairingState = { state: "accepted" };
      service.snapshot = fakeSnapshot({ state: "trusted" });
    };
    const { exitCode, result, stdout, service: used } = await run(["pair", "--code", "PAIR-CODE-SECRET-1"], {
      service,
    });
    expect(exitCode).toBe(0);
    expect(used.joined).toEqual(["PAIR-CODE-SECRET-1"]);
    expect(used.calls).toEqual(["start", "join", "dispose"]);
    expect(result).toMatchObject({
      command: "pair",
      ok: true,
      state: "trusted",
      pairing: { joined: true, accepted: true, mailboxState: "accepted", waitedMs: 120_000 },
    });
    expect(stdout).not.toContain("PAIR-CODE-SECRET-1");
  });

  it("returns after joining when --wait-ms 0 is given", async () => {
    const service = new FakeService(fakeSnapshot({ state: "pendingPairing", trust: null }));
    service.onJoin = () => {
      service.pairingState = { state: "waitingAccept" };
    };
    const { exitCode, result } = await run(["pair", "--code", "PAIR-CODE-2", "--wait-ms", "0"], { service });
    expect(exitCode).toBe(0);
    expect(result).toMatchObject({
      state: "pendingPairing",
      pairing: { joined: true, accepted: false, mailboxState: "waitingAccept", waitedMs: 0 },
    });
  });

  it("refuses to join when the device is not pendingPairing", async () => {
    const service = new FakeService(fakeSnapshot({ state: "trusted" }));
    const { exitCode, stderr, service: used } = await run(["pair", "--code", "PAIR-CODE-3", "--wait-ms", "0"], {
      service,
    });
    expect(exitCode).toBe(1);
    expect(used.joined).toEqual([]);
    expect(parseStderr(stderr)).toMatchObject({
      data: { command: "pair", code: "ACCOUNT_STATE", details: { state: "trusted" } },
    });
  });

  it("fails with PAIR_NOT_ACCEPTED when no trusted device accepts in time", async () => {
    const clock = { at: 0 };
    const service = new FakeService(fakeSnapshot({ state: "pendingPairing", trust: null }));
    const { exitCode, stderr, stdout } = await run(["pair", "--code", "PAIR-CODE-SECRET-4", "--wait-ms", "1200"], {
      service,
      now: () => clock.at,
      sleep: async (ms) => {
        clock.at += ms;
      },
    });
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(clock.at).toBe(1200);
    expect(stderr).not.toContain("PAIR-CODE-SECRET-4");
    expect(parseStderr(stderr)).toMatchObject({
      data: { command: "pair", code: "PAIR_NOT_ACCEPTED", details: { state: "pendingPairing", waitedMs: 1200 } },
    });
  });

  it("keeps polling across a transient start() failure while waiting", async () => {
    const clock = { at: 0 };
    const service = new FakeService(fakeSnapshot({ state: "pendingPairing", trust: null }));
    let starts = 0;
    service.start = async () => {
      starts += 1;
      if (starts === 2) throw new Error("relay unreachable");
      if (starts >= 3) service.snapshot = fakeSnapshot({ state: "trusted" });
    };
    const { exitCode, result } = await run(["pair", "--code", "PAIR-CODE-5", "--wait-ms", "5000"], {
      service,
      now: () => clock.at,
      sleep: async (ms) => {
        clock.at += ms;
      },
    });
    expect(exitCode).toBe(0);
    expect(starts).toBeGreaterThanOrEqual(3);
    expect(result.state).toBe("trusted");
  });
});

/* -------------------------------------------------------------------------- */
/* Configuration errors and help                                              */
/* -------------------------------------------------------------------------- */

describe("configuration errors", () => {
  it("requires a relay origin", async () => {
    const { exitCode, stderr } = await run(["status", "--wait-ms", "0"], {
      env: { PI_HOST_RELAY_ORIGIN: "" },
    });
    expect(exitCode).toBe(1);
    expect(parseStderr(stderr)).toMatchObject({ data: { command: "status", code: "RELAY_ORIGIN_REQUIRED" } });
  });

  it("rejects a relay origin with a path or trailing slash", async () => {
    const { exitCode, stderr } = await run(["status", "--relay", "https://relay.example/path", "--wait-ms", "0"]);
    expect(exitCode).toBe(1);
    expect(parseStderr(stderr)).toMatchObject({ data: { code: "INVALID_ARGUMENT" } });
  });

  it("maps an argument error to a non-zero exit code with structured stderr", async () => {
    const { exitCode, stderr, stdout } = await run(["share", "maybe"]);
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(parseStderr(stderr)).toMatchObject({ level: "error", message: "account command failed", data: { code: "INVALID_ARGUMENT" } });
  });

  it("prints usage for --help without touching host-core", async () => {
    const host = new FakeHost();
    const { exitCode, stdout, host: used } = await run(["status", "--help"], { host });
    expect(exitCode).toBe(0);
    expect(stdout).toContain("pi-host account");
    expect(stdout).toContain("account pair --code");
    expect(used.calls).toEqual([]);
  });

  it("disposes the service and the host both on success and on failure", async () => {
    const ok = await run(["status", "--wait-ms", "0"]);
    expect(ok.service.disposed).toBe(true);
    expect(ok.host.disposed).toBe(true);

    const failing = await run(["logout"], { host: failingHost() });
    expect(failing.service.disposed).toBe(true);
    expect(failing.host.disposed).toBe(true);
  });
});

function failingHost(): FakeHost {
  const host = new FakeHost();
  host.clearError = new Error("clear failed");
  return host;
}

/* -------------------------------------------------------------------------- */
/* SecretBox over host-core secrets.*                                         */
/* -------------------------------------------------------------------------- */

describe("hostCoreSecretProtector", () => {
  it("round-trips a secret through host-core secrets.* and reports fallback protection", async () => {
    const host = new FakeHost();
    const protector = await hostCoreSecretProtector(host);
    expect(protector.protection).toBe("fallback");
    const plaintext = new TextEncoder().encode("{\"accessToken\":\"tok-secret\"}");
    const sealed = await protector.protect("pi-relay.tokens.v1", plaintext);
    expect(new TextDecoder().decode(sealed)).not.toContain("tok-secret");
    expect(await protector.unprotect("pi-relay.tokens.v1", sealed)).toEqual(plaintext);
    // A different secret name fails the AAD check.
    expect(await protector.unprotect("other.name", sealed)).toBeNull();
    // Tampered bytes fail authentication instead of throwing.
    const tampered = Uint8Array.from(sealed);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0xff) & 0xff;
    expect(await protector.unprotect("pi-relay.tokens.v1", tampered)).toBeNull();
    expect(await protector.unprotect("pi-relay.tokens.v1", new Uint8Array(4))).toBeNull();
  });

  it("creates the protector key once and reuses the host-core copy", async () => {
    const host = new FakeHost();
    await hostCoreSecretProtector(host);
    const setsAfterFirst = host.calls.filter((call) => call.method === "secrets.set");
    expect(setsAfterFirst).toHaveLength(1);
    const protector = await hostCoreSecretProtector(host);
    expect(host.calls.filter((call) => call.method === "secrets.set")).toHaveLength(1);
    const sealed = await (await hostCoreSecretProtector(host)).protect("name", new TextEncoder().encode("x"));
    expect(await protector.unprotect("name", sealed)).toEqual(new TextEncoder().encode("x"));
    expect([...host.secrets.keys()]).toEqual(["secret:pi-host:account:protector-key.v1"]);
  });

  it("seals and opens relay-client token blobs (sealTokens/openTokens contract)", async () => {
    const host = new FakeHost();
    const protector = await hostCoreSecretProtector(host);
    const tokens = {
      accessToken: "access-token-value",
      refreshToken: "refresh-token-value",
      accessExpiresAt: "2026-12-01T01:00:00.000Z",
      refreshExpiresAt: "2027-01-01T00:00:00.000Z",
    };
    const blob = await sealTokens(protector, tokens);
    expect(JSON.stringify(blob)).not.toContain("access-token-value");
    expect(JSON.stringify(blob)).not.toContain("refresh-token-value");
    // A second protector instance over the same host-core store opens it again.
    const reopened = await hostCoreSecretProtector(host);
    expect(await openTokens(reopened, blob)).toEqual(tokens);
  });

  it("refuses a stored protector key of the wrong length", async () => {
    const host = new FakeHost();
    host.secrets.set("secret:pi-host:account:protector-key.v1", Buffer.from("short").toString("base64url"));
    await expect(hostCoreSecretProtector(host)).rejects.toMatchObject({ code: "HOST_UNAVAILABLE" });
  });
});

describe("redact", () => {
  it("replaces known secrets and ignores very short values", () => {
    expect(redact("password=abc123 code=xy", ["abc123", "xy"])).toBe("password=[redacted] code=xy");
  });
});
