/*
 * `pi-host account ...` — the headless account CLI (detailed design §5.10, P6).
 *
 * The commands are thin orchestration over `@pi-harbor/relay-client`'s
 * `AccountService`; every business rule (sign-in proof, pairing MACs, ledger
 * fold, sign-out withdrawal) lives there. This module only:
 *
 *   1. parses the command (`./account-argv.ts`),
 *   2. wires the real ports (host-core `secrets.*` as the `SecretBox`,
 *      `fileAccountStore` under the host data directory, Node crypto, `ws`),
 *   3. runs the one-shot lifecycle (start → command → dispose),
 *   4. prints one `PI_HOST_ACCOUNT {json}` line to stdout, or a structured
 *      error line to stderr with a non-zero exit code.
 *
 * Nothing here ever prints a token, a secret, a vault key, a recovery key, or
 * a pairing code: outputs are allowlisted fields of the service snapshot, and
 * the error formatter scrubs known secret values from every message.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import {
  type AccountSnapshot,
  type AccountState,
  AccountStateError,
  DefaultAccountService,
  isRelayError,
  type SecretProtector,
  type SignInInput,
} from "@pi-harbor/relay-client/account";
import {
  createNodeSigningPort,
  createWebSocketFactory,
  fileAccountStore,
  nodeCrypto,
} from "@pi-harbor/relay-client/node";
import { fingerprintOf } from "@pi-harbor/relay-client/protocol";
import { HostProcess } from "@pi-harbor/host-runtime";
import WebSocket from "ws";

import {
  ACCOUNT_USAGE,
  AccountCliError,
  parseAccountCommand,
  type AccountInvocation,
} from "./account-argv.js";
import { hostCoreCandidates } from "./config.js";
import { loadOrCreateHostId } from "./credentials.js";

/** The host-core `secrets.*` ref holding the 32-byte token-protection key. */
const PROTECTOR_KEY_REF = "secret:pi-host:account:protector-key.v1";
const PROTECTOR_KEY_BYTES = 32;
const GCM_NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const PASSWORD_MAX_BYTES = 4_096;

/** Where the account document lives inside the host data directory. */
const ACCOUNT_DIRECTORY = "account";
const ACCOUNT_DOCUMENT_FILE = "state.v1.json";

/** How often the pair wait loop refreshes the chain / the link poll runs. */
const PAIR_POLL_MS = 500;
const LINK_POLL_MS = 100;
const DEFAULT_LINK_WAIT_MS = 1_500;
const DEFAULT_PAIR_WAIT_MS = 120_000;

/** `RelayOriginSchema` (`packages/shared/src/relay/primitives.ts:52`). */
const RELAY_ORIGIN_PATTERN = /^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;

/* -------------------------------------------------------------------------- */
/* Ports the runner injects                                                  */
/* -------------------------------------------------------------------------- */

/** The subset of `DefaultAccountService` the CLI drives; tests replace it. */
export interface AccountCliService {
  start(): Promise<void>;
  dispose(): Promise<void>;
  getSnapshot(): AccountSnapshot;
  signIn(input: SignInInput): Promise<void>;
  completeGenesis(input: { includeRecovery: boolean }): Promise<void>;
  signOut(): Promise<void>;
  setSharing(enabled: boolean): Promise<void>;
  readonly pairing: {
    join(code: string): Promise<void>;
    snapshot?(): { readonly state: string } | null;
  };
}

/** A connected host-core: SecretBox storage plus the `configSync.*` RPCs. */
export interface AccountHostRpc {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  dispose(): Promise<void>;
}

export type AccountCliSession = {
  service: AccountCliService;
  dispose(): Promise<void>;
};

export type AccountServiceInput = {
  relayOrigin: string;
  dataDir: string;
  host: AccountHostRpc;
  deviceLabel: string | null;
};

export type CliStdin = NodeJS.ReadableStream & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
};

export type CliWriter = { write(chunk: string): unknown };

export type AccountCliIo = {
  stdout: CliWriter;
  stderr: CliWriter;
  stdin: CliStdin;
  env: NodeJS.ProcessEnv;
};

export type AccountCliDependencies = {
  io?: Partial<AccountCliIo>;
  /** Opens the account service over the injected host-core; tests replace it. */
  openService?: (input: AccountServiceInput) => Promise<AccountCliSession>;
  /** Spawns and handshakes host-core; tests replace it. */
  connectHost?: (input: { dataDir: string; binaryPath: string }) => Promise<AccountHostRpc>;
  /** Reads a hidden password from the terminal; tests replace it. */
  promptPassword?: (label: string) => Promise<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/* -------------------------------------------------------------------------- */
/* Runner                                                                     */
/* -------------------------------------------------------------------------- */

type RunContext = {
  io: AccountCliIo;
  deps: Required<Pick<AccountCliDependencies, "now" | "sleep">> & AccountCliDependencies;
  host: AccountHostRpc;
  service: AccountCliService;
  scrub: string[];
};

export async function runAccountCli(
  argv: readonly string[],
  deps: AccountCliDependencies = {},
): Promise<number> {
  const io = resolveIo(deps.io);
  const resolvedDeps: RunContext["deps"] = {
    ...deps,
    now: deps.now ?? (() => Date.now()),
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms))),
  };
  const scrub: string[] = [];
  let command: string | null = null;
  let host: AccountHostRpc | null = null;
  let session: AccountCliSession | null = null;
  try {
    const invocation = parseAccountCommand(argv);
    command = invocation.kind;
    if (invocation.kind === "help") {
      io.stdout.write(ACCOUNT_USAGE);
      return 0;
    }
    const dataDir = resolve(invocation.options.dataDir ?? io.env.PI_HARBOR_DATA_DIR ?? join(homedir(), ".pi-harbor"));
    const relayOrigin = resolveRelayOrigin(invocation.options.relay, io.env);
    const binaryPath = resolveHostCoreBinary(invocation.options.hostCore, io.env);
    const password = invocation.kind === "login" ? await resolvePassword(invocation, io, resolvedDeps, scrub) : null;
    host = await (deps.connectHost ?? connectHostProcess)({ dataDir, binaryPath });
    session = await (deps.openService ?? openDefaultAccountService)({
      relayOrigin,
      dataDir,
      host,
      deviceLabel: invocation.options.deviceLabel,
    });
    const context: RunContext = {
      io,
      deps: resolvedDeps,
      host,
      service: session.service,
      scrub,
    };
    const result = await execute(invocation, password, context);
    io.stdout.write(`PI_HOST_ACCOUNT ${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    const payload = {
      ts: new Date().toISOString(),
      level: "error",
      channel: "pi-host-account",
      message: "account command failed",
      data: { command, ...describeFailure(error) },
    };
    // Last line of defence: no known secret value may reach stderr, even from a
    // relay or host-core message that echoed it back.
    io.stderr.write(`${redact(JSON.stringify(payload), scrub)}\n`);
    return 1;
  } finally {
    await closeQuietly(session, io, "service", scrub);
    await closeQuietly(host, io, "host", scrub);
  }
}

async function closeQuietly(
  resource: { dispose(): Promise<void> } | null,
  io: AccountCliIo,
  what: string,
  scrub: readonly string[],
): Promise<void> {
  if (resource === null) return;
  try {
    await resource.dispose();
  } catch (error) {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level: "warn",
      channel: "pi-host-account",
      message: `disposing the ${what} failed`,
      data: { error: error instanceof Error ? error.message : String(error) },
    });
    io.stderr.write(`${redact(line, scrub)}\n`);
  }
}

function resolveIo(io: Partial<AccountCliIo> | undefined): AccountCliIo {
  return {
    stdout: io?.stdout ?? process.stdout,
    stderr: io?.stderr ?? process.stderr,
    stdin: io?.stdin ?? process.stdin,
    env: io?.env ?? process.env,
  };
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                   */
/* -------------------------------------------------------------------------- */

async function execute(
  invocation: Exclude<AccountInvocation, { kind: "help" }>,
  password: string | null,
  context: RunContext,
): Promise<Record<string, unknown>> {
  switch (invocation.kind) {
    case "login":
      return login(invocation, password ?? "", context);
    case "logout":
      return logout(context);
    case "status":
      return status(invocation.waitMs, context);
    case "pair":
      return pair(invocation.code, invocation.waitMs, context);
    case "share":
      return share(invocation.enabled, context);
    case "devices":
      return devices(invocation.waitMs, context);
  }
}

async function login(
  invocation: Extract<AccountInvocation, { kind: "login" }>,
  password: string,
  context: RunContext,
): Promise<Record<string, unknown>> {
  const { service, io, scrub } = context;
  const setupCode =
    invocation.setupCode ?? nonEmpty(io.env.PI_HOST_ACCOUNT_SETUP_CODE);
  if (setupCode !== null) scrub.push(setupCode);
  await service.start();
  await service.signIn({
    email: invocation.email,
    password,
    ...(setupCode === null ? {} : { setupCode }),
  });
  let snapshot = service.getSnapshot();
  // A brand-new account starts in `genesisPending`: nothing is trusted until
  // the genesis entry exists. The CLI has no recovery-key command, so the
  // genesis entry is written without a recovery descriptor (README limitation).
  let genesisCompleted = false;
  if (snapshot.state === "genesisPending") {
    await service.completeGenesis({ includeRecovery: false });
    genesisCompleted = true;
    snapshot = service.getSnapshot();
  }
  return {
    command: "login",
    ok: true,
    ...describeAccount(snapshot),
    genesisCompleted,
    nextStep: nextStepFor(snapshot.state),
  };
}

async function logout(context: RunContext): Promise<Record<string, unknown>> {
  const { service, host } = context;
  await service.start();
  const before = service.getSnapshot();
  // §5.9 order that lives in the service: withdraw from every Host, report
  // `signedOut`, stop the link, revoke this device's token family, clear the
  // local tokens. The vault namespace is cleared next, in host-core.
  await service.signOut();
  const after = service.getSnapshot();
  try {
    await host.call("configSync.account.clear", { scope: "signOut" });
  } catch (error) {
    const failure = describeFailure(error);
    throw new AccountCliError(
      "LOGOUT_INCOMPLETE",
      "the account signed out locally, but host-core did not clear the account vault",
      { signedOut: true, state: after.state, hostError: failure },
    );
  }
  return {
    command: "logout",
    ok: true,
    state: after.state,
    previousState: before.state,
    email: after.email ?? null,
    configSync: { cleared: true, scope: "signOut" },
  };
}

async function status(waitMs: number | null, context: RunContext): Promise<Record<string, unknown>> {
  const { service, host, deps } = context;
  await service.start();
  await waitForLink(service, waitMs ?? DEFAULT_LINK_WAIT_MS, deps.now, deps.sleep);
  const snapshot = service.getSnapshot();
  const configSync = await readConfigSyncSummary(host);
  const trusted = snapshot.trust?.devices.size ?? 0;
  return {
    command: "status",
    ok: true,
    ...describeAccount(snapshot),
    deviceCount: trusted,
    pendingDeviceCount: snapshot.pendingDevices.length,
    configSync,
  };
}

async function pair(
  code: string,
  waitMs: number | null,
  context: RunContext,
): Promise<Record<string, unknown>> {
  const { service, deps, scrub } = context;
  scrub.push(code);
  await service.start();
  const before = service.getSnapshot();
  // §3.8: the joining side of a pairing mailbox. Only a device that signed in
  // and is missing from the chain can join; a trusted device would create the
  // code instead (`pairing.create`, Desktop).
  if (before.state !== "pendingPairing") {
    throw new AccountCliError("ACCOUNT_STATE", `pairing join is not available in state ${before.state}`, {
      state: before.state,
    });
  }
  await service.pairing.join(code);
  const wait = waitMs ?? DEFAULT_PAIR_WAIT_MS;
  const accepted = wait > 0 ? await waitForTrust(service, wait, deps.now, deps.sleep) : service.getSnapshot().state === "trusted";
  const snapshot = service.getSnapshot();
  if (!accepted && wait > 0) {
    throw new AccountCliError(
      "PAIR_NOT_ACCEPTED",
      "the pairing mailbox was joined but no trusted device accepted it in time; confirm the new device on a trusted device and run `pair --code` again",
      { state: snapshot.state, waitedMs: wait },
    );
  }
  return {
    command: "pair",
    ok: true,
    ...describeAccount(snapshot),
    pairing: {
      joined: true,
      accepted,
      mailboxState: service.pairing.snapshot?.()?.state ?? null,
      waitedMs: wait,
    },
  };
}

async function share(enabled: boolean, context: RunContext): Promise<Record<string, unknown>> {
  const { service } = context;
  await service.start();
  // Persists the consent in the account document and reports it on the device
  // link when one is connected (`AccountService.setSharing`, §3.13).
  await service.setSharing(enabled);
  const snapshot = service.getSnapshot();
  return {
    command: "share",
    ok: true,
    ...describeAccount(snapshot),
  };
}

async function devices(waitMs: number | null, context: RunContext): Promise<Record<string, unknown>> {
  const { service, deps } = context;
  await service.start();
  await waitForLink(service, waitMs ?? DEFAULT_LINK_WAIT_MS, deps.now, deps.sleep);
  const snapshot = service.getSnapshot();
  return {
    command: "devices",
    ok: true,
    state: snapshot.state,
    selfDeviceId: snapshot.deviceId,
    relayReachable: snapshot.relayReachable ?? null,
    devices: describeDevices(snapshot),
    pending: snapshot.pendingDevices.map((row) => ({
      deviceId: row.deviceId,
      fingerprint: safeFingerprint(row.deviceId),
      label: row.label,
      platform: row.platform,
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
    })),
  };
}

/* -------------------------------------------------------------------------- */
/* Snapshot rendering (allowlisted fields only; never tokens or secrets)      */
/* -------------------------------------------------------------------------- */

export function describeAccount(snapshot: AccountSnapshot): Record<string, unknown> {
  const trust = snapshot.trust;
  return {
    state: snapshot.state,
    disabledReason: snapshot.disabledReason,
    email: snapshot.email,
    accountId: snapshot.accountId,
    deviceId: snapshot.deviceId,
    deviceLabel: snapshot.deviceLabel,
    platform: snapshot.platform,
    hostId: snapshot.hostId,
    genesisHash: snapshot.genesisHash,
    secretProtection: snapshot.secretProtection,
    sharingEnabled: snapshot.sharingEnabled ?? false,
    relayReachable: snapshot.relayReachable ?? null,
    trust:
      trust === null
        ? null
        : {
            genesisHash: trust.genesisHash,
            headSeq: trust.headSeq,
            deviceCount: trust.devices.size,
            recoveryActive: trust.recovery.active !== undefined,
            recoveryPending: trust.recovery.pending !== undefined,
            vaultGeneration: trust.vault?.generation ?? null,
          },
  };
}

export function describeDevices(snapshot: AccountSnapshot): Array<Record<string, unknown>> {
  const trust = snapshot.trust;
  if (trust === null) return [];
  const presence = snapshot.devicePresence ?? new Map();
  const relayReachable = snapshot.relayReachable === true;
  const rows: Array<Record<string, unknown>> = [];
  for (const [deviceId, trusted] of trust.devices) {
    const seen = presence.get(deviceId);
    const self = deviceId === snapshot.deviceId;
    rows.push({
      deviceId,
      self,
      fingerprint: safeFingerprint(deviceId),
      label: trusted.descriptor.label,
      platform: trusted.descriptor.platform,
      hostId: trusted.descriptor.hostId,
      vaultAccess: trusted.vaultAccess,
      via: trusted.via,
      addedSeq: trusted.addedSeq,
      lastSignedSeq: trusted.lastSignedSeq,
      // `null` means "not known": the link has not reported presence yet.
      online: seen !== undefined ? seen.online : self && relayReachable ? true : null,
      sharing: seen !== undefined ? seen.sharing : self && relayReachable ? snapshot.sharingEnabled === true : null,
    });
  }
  return rows;
}

function nextStepFor(state: AccountState): string | null {
  if (state === "pendingPairing") return "pair --code <code shown on a trusted device>";
  if (state === "trusted") return null;
  if (state === "genesisPending") return null;
  return null;
}

function safeFingerprint(deviceId: string): string | null {
  try {
    return fingerprintOf(deviceId);
  } catch {
    // A relay-reported pending row is unsigned; never fail the listing on one.
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* configSync summary                                                     */
/* -------------------------------------------------------------------------- */

type ConfigSyncSummary =
  | {
      readonly ok: true;
      readonly configured: boolean | null;
      readonly enabled: boolean | null;
      readonly paused: boolean | null;
      readonly locked: boolean | null;
      readonly status: string | null;
      readonly backend: string | null;
      readonly account: Record<string, unknown> | null;
    }
  | { readonly ok: false; readonly error: FailureDescription };

async function readConfigSyncSummary(host: AccountHostRpc): Promise<ConfigSyncSummary> {
  let state: unknown;
  try {
    state = await host.call<unknown>("configSync.getState");
  } catch (error) {
    return { ok: false, error: describeFailure(error) };
  }
  const record = asRecord(state) ?? {};
  const account = asRecord(record.account);
  return {
    ok: true,
    configured: booleanOrNull(record.configured),
    enabled: booleanOrNull(record.enabled),
    paused: booleanOrNull(record.paused),
    locked: booleanOrNull(record.locked),
    status: typeof record.status === "string" ? record.status : null,
    backend: typeof record.backend === "string" ? record.backend : null,
    // Only the public account-backend facts (§6.8); never tokens or keys.
    account:
      account === null
        ? null
        : {
            vaultId: typeof account.vaultId === "string" ? account.vaultId : null,
            generation: typeof account.generation === "number" ? account.generation : null,
            authRequired: booleanOrNull(account.authRequired),
            credentialsExpiring: booleanOrNull(account.credentialsExpiring),
            rotation: account.rotation !== undefined && account.rotation !== null,
            rollback: account.rollback !== undefined && account.rollback !== null,
            fork: account.fork !== undefined && account.fork !== null,
          },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/* -------------------------------------------------------------------------- */
/* Waits                                                                      */
/* -------------------------------------------------------------------------- */

/** Gives the device link a bounded chance to become ready (presence hints). */
async function waitForLink(
  service: AccountCliService,
  waitMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (!(waitMs > 0)) return;
  const deadline = now() + waitMs;
  for (;;) {
    if (service.getSnapshot().relayReachable === true) return;
    const remaining = deadline - now();
    if (remaining <= 0) return;
    await sleep(Math.min(LINK_POLL_MS, remaining));
  }
}

/**
 * Waits until the chain admits this device (`trusted`). While waiting it
 * re-runs `start()` (idempotent), which pulls the ledger again; a connected
 * link advances the same state from `pairing.event`. Returns `false` when the
 * deadline passes or the device becomes `removed`/`disabled`.
 */
async function waitForTrust(
  service: AccountCliService,
  waitMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const deadline = now() + waitMs;
  for (;;) {
    const state = service.getSnapshot().state;
    if (state === "trusted") return true;
    if (state === "removed" || state === "disabled") return false;
    const remaining = deadline - now();
    if (remaining <= 0) return false;
    await sleep(Math.min(PAIR_POLL_MS, remaining));
    try {
      await service.start();
    } catch {
      // A transient relay failure must not end the wait; the loop retries until
      // the deadline and the caller reports the final state.
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Password                                                                   */
/* -------------------------------------------------------------------------- */

async function resolvePassword(
  invocation: Extract<AccountInvocation, { kind: "login" }>,
  io: AccountCliIo,
  deps: Pick<AccountCliDependencies, "promptPassword">,
  scrub: string[],
): Promise<string> {
  let password: string;
  if (invocation.passwordStdin) {
    password = await readFirstLine(io.stdin);
  } else if (nonEmpty(io.env.PI_HOST_ACCOUNT_PASSWORD) !== null) {
    password = io.env.PI_HOST_ACCOUNT_PASSWORD!;
  } else {
    const prompt = deps.promptPassword ?? ((label: string) => promptHidden(label, io.stdin, io.stderr));
    password = await prompt("Account password: ");
  }
  if (password.length === 0) {
    throw new AccountCliError(
      "PASSWORD_REQUIRED",
      "no account password was provided; set PI_HOST_ACCOUNT_PASSWORD, pass --password-stdin, or run in a terminal",
    );
  }
  scrub.push(password);
  return password;
}

function nonEmpty(value: string | undefined): string | null {
  return value === undefined || value.length === 0 ? null : value;
}

/** First line of `stdin`, trailing newline stripped; other whitespace is kept. */
function readFirstLine(stdin: CliStdin): Promise<string> {
  return new Promise<string>((resolveLine, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      if (error) {
        reject(error);
        return;
      }
      resolveLine(Buffer.concat(chunks).toString("utf8").replace(/\r?\n[\s\S]*$/, ""));
    };
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > PASSWORD_MAX_BYTES) {
        finish(new AccountCliError("INVALID_ARGUMENT", "the password on stdin is too long"));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => finish();
    const onError = () => finish(new AccountCliError("PASSWORD_REQUIRED", "reading the password from stdin failed"));
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
  });
}

/** Hidden terminal prompt: the typed characters are never echoed. */
function promptHidden(label: string, stdin: CliStdin, stderr: CliWriter): Promise<string> {
  return new Promise<string>((resolveLine, reject) => {
    if (stdin.isTTY !== true || typeof stdin.setRawMode !== "function") {
      reject(
        new AccountCliError(
          "PASSWORD_REQUIRED",
          "stdin is not a terminal; set PI_HOST_ACCOUNT_PASSWORD or pass --password-stdin",
        ),
      );
      return;
    }
    stderr.write(label);
    const previousRaw = stdin.isRaw === true;
    stdin.setRawMode(true);
    stdin.setEncoding?.("utf8");
    stdin.resume();
    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode?.(previousRaw);
      stdin.pause();
    };
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === "\r" || character === "\n") {
          cleanup();
          stderr.write("\n");
          resolveLine(value);
          return;
        }
        if (character === "\u0003") {
          cleanup();
          stderr.write("\n");
          reject(new AccountCliError("CANCELLED", "password entry was cancelled"));
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += character;
      }
    };
    stdin.on("data", onData);
  });
}

/* -------------------------------------------------------------------------- */
/* Configuration resolution                                                   */
/* -------------------------------------------------------------------------- */

export function resolveRelayOrigin(option: string | null, env: NodeJS.ProcessEnv): string {
  const raw = option ?? nonEmpty(env.PI_HOST_RELAY_ORIGIN);
  if (raw === null) {
    throw new AccountCliError(
      "RELAY_ORIGIN_REQUIRED",
      "no relay origin is configured; pass --relay <origin> or set PI_HOST_RELAY_ORIGIN",
    );
  }
  if (!RELAY_ORIGIN_PATTERN.test(raw)) {
    throw new AccountCliError(
      "INVALID_ARGUMENT",
      "the relay origin must be an http(s) origin with no path, query, or trailing slash",
    );
  }
  return raw;
}

export function resolveHostCoreBinary(option: string | null, env: NodeJS.ProcessEnv): string {
  const candidates = [option, nonEmpty(env.PI_HOST_CORE_BIN), nonEmpty(env.PI_HARBOR_HOST_BIN), ...hostCoreCandidates()].filter(
    (candidate): candidate is string => candidate !== null && candidate.length > 0,
  );
  for (const candidate of candidates) {
    const path = resolve(candidate);
    if (existsSync(path)) return path;
  }
  throw new AccountCliError(
    "HOST_CORE_NOT_FOUND",
    "the host-core binary was not found; pass --host-core <path> or set PI_HOST_CORE_BIN",
  );
}

/* -------------------------------------------------------------------------- */
/* Real wiring                                                                */
/* -------------------------------------------------------------------------- */

/** Spawns host-core for the CLI's one-shot RPCs and disposes it afterwards. */
async function connectHostProcess(input: { dataDir: string; binaryPath: string }): Promise<AccountHostRpc> {
  let stderrTail = "";
  const host = new HostProcess({
    binaryPath: input.binaryPath,
    dataDir: input.dataDir,
    onStderr: (text: string) => {
      stderrTail = `${stderrTail}${text}`.slice(-2_000);
    },
  });
  try {
    await host.handshake();
  } catch (error) {
    await host.dispose().catch(() => undefined);
    const detail = stderrTail.trim().split("\n").at(-1) ?? "";
    throw new AccountCliError(
      "HOST_UNAVAILABLE",
      `host-core did not answer the handshake${detail.length > 0 ? `: ${detail}` : ""}`,
    );
  }
  return {
    call: <T>(method: string, params?: Record<string, unknown>) => host.call<T>(method, params ?? {}),
    dispose: () => host.dispose(),
  };
}

/**
 * The `SecretBox` (design §3, implemented as relay-client's `SecretProtector`):
 * a 32-byte AES-256-GCM key kept in host-core's `secrets.*` store (the
 * file-backed machine-key store, which needs no OS keychain and therefore works
 * headless). `protection` is reported as `"fallback"`, truthfully: host-core's
 * backend is `file_fallback`, not an OS keystore.
 *
 * Blob layout matches relay-client's `cryptoSecretProtector` contract:
 * `nonce (12) || ciphertext || tag (16)`, with the secret name as AAD.
 */
export async function hostCoreSecretProtector(host: AccountHostRpc): Promise<SecretProtector> {
  const key = await loadOrCreateProtectorKey(host);
  return {
    protection: "fallback",
    async protect(name, plaintext) {
      const nonce = randomBytes(GCM_NONCE_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(Buffer.from(name, "utf8"));
      const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
      return new Uint8Array(Buffer.concat([nonce, body]));
    },
    async unprotect(name, sealed) {
      // The port contract: `null` means the bytes cannot be opened (another key,
      // a rotated secret, or a damaged blob), never a crash of the caller.
      if (sealed.length <= GCM_NONCE_BYTES + GCM_TAG_BYTES) return null;
      const nonce = sealed.subarray(0, GCM_NONCE_BYTES);
      const tag = sealed.subarray(sealed.length - GCM_TAG_BYTES);
      const body = sealed.subarray(GCM_NONCE_BYTES, sealed.length - GCM_TAG_BYTES);
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, nonce);
        decipher.setAAD(Buffer.from(name, "utf8"));
        decipher.setAuthTag(tag);
        return new Uint8Array(Buffer.concat([decipher.update(body), decipher.final()]));
      } catch {
        return null;
      }
    },
  };
}

async function loadOrCreateProtectorKey(host: AccountHostRpc): Promise<Buffer> {
  const existing = await readProtectorKey(host);
  if (existing !== null) return existing;
  const created = randomBytes(PROTECTOR_KEY_BYTES);
  await host.call("secrets.set", { secretRef: PROTECTOR_KEY_REF, value: created.toString("base64url") });
  // Read back: if another process created the key first, converge on the stored
  // one instead of keeping a divergent in-memory key.
  const stored = await readProtectorKey(host);
  if (stored === null) {
    throw new AccountCliError("HOST_UNAVAILABLE", "host-core did not persist the account protector key");
  }
  return stored;
}

async function readProtectorKey(host: AccountHostRpc): Promise<Buffer | null> {
  const answer = await host.call<{ value?: string | null }>("secrets.getForRuntime", { secretRef: PROTECTOR_KEY_REF });
  if (answer.value === null || answer.value === undefined) return null;
  const key = Buffer.from(answer.value, "base64url");
  if (key.length !== PROTECTOR_KEY_BYTES) {
    throw new AccountCliError("HOST_UNAVAILABLE", "the stored account protector key is not 32 bytes");
  }
  return key;
}

/** The production wiring: relay-client over Node crypto, host-core secrets, ws link. */
async function openDefaultAccountService(input: AccountServiceInput): Promise<AccountCliSession> {
  const accountDir = join(input.dataDir, "pi-host", ACCOUNT_DIRECTORY);
  await mkdir(accountDir, { recursive: true, mode: 0o700 });
  const protector = await hostCoreSecretProtector(input.host);
  const hostId = await loadOrCreateHostId(input.dataDir);
  const service = new DefaultAccountService({
    relayOrigin: input.relayOrigin,
    store: fileAccountStore(join(accountDir, ACCOUNT_DOCUMENT_FILE)),
    protector,
    crypto: nodeCrypto,
    signing: createNodeSigningPort(),
    platform: process.platform,
    hostId,
    ...(input.deviceLabel === null ? {} : { deviceLabel: input.deviceLabel }),
    // The device link provides presence (`online`), pairing events and the
    // §4 account-device path; without it the CLI would be relay-less.
    sockets: createWebSocketFactory((url, protocols) => new WebSocket(url, protocols)),
  });
  return {
    service,
    dispose: () => service.dispose(),
  };
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type FailureDescription = {
  readonly code: string;
  readonly message: string;
  readonly httpStatus?: number;
  readonly state?: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

/** Maps an unknown failure to a structured `{ code, message }` pair. */
export function describeFailure(error: unknown): FailureDescription {
  if (error instanceof AccountCliError) {
    return {
      code: error.code,
      message: error.message,
      ...(Object.keys(error.details).length > 0 ? { details: error.details } : {}),
    };
  }
  if (isRelayError(error)) {
    return {
      code: error.code,
      message: error.message,
      ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
    };
  }
  if (error instanceof AccountStateError) {
    return { code: "ACCOUNT_STATE", message: error.message, state: error.state };
  }
  const message = error instanceof Error ? error.message : String(error);
  const candidate = (error as { errorCode?: unknown } | null)?.errorCode;
  return { code: typeof candidate === "string" && candidate.length > 0 ? candidate : "INTERNAL", message };
}

/** Replaces every known secret value with `[redacted]`. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 3) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

export { ACCOUNT_USAGE, AccountCliError, parseAccountCommand };
export type { AccountInvocation };
