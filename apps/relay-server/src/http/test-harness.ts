import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { rawPrivateKey } from "@pi-harbor/relay-client/node";
import { type RelayLogger, SILENT_LOGGER } from "../audit/log.js";
import {
  type DeviceDescriptor,
  type LedgerEntry,
  SIGNING_CONTEXTS,
  type SigningContext,
  type TokenResponse,
  type WrapContent,
  type WrapObject,
} from "@pi-harbor/shared/relay";
import { signingBytes } from "../auth/verify.js";
import { encodeBase64Url } from "../base64url.js";
import type { JcsValue } from "../canonical.js";
import { loadRelayConfig, type RelayConfig } from "../config.js";
import type { RelayDb } from "../db/relay-db.js";
import { createTestSchema, type TestSchema } from "../db/test-support.js";
import { deviceIdFromSignPub } from "../device-id.js";
import { type RelayRuntime, startRelay } from "../index.js";
import { createTrustCache, type TrustCache } from "../ledger/trust-state.js";
import { createRelayServer, type RelayServer } from "./server.js";

/*
 * Support for the HTTP route tests: a relay on an ephemeral port, a device
 * identity built the way a client builds one, and the signed requests each
 * endpoint needs. It is excluded from nothing but is never imported by
 * production code.
 */

const SPKI_PREFIX_LENGTH = 12;
const TEST_ORIGIN = "http://127.0.0.1:8787";
const TEST_CREATED_AT = "2026-01-01T00:00:00.000Z";

export interface TestDevice {
  readonly deviceId: string;
  readonly signPub: string;
  readonly privateKey: KeyObject;
  /** The Ed25519 seed behind `privateKey`, for signers that take a raw seed. */
  readonly signSeed: Uint8Array;
  readonly descriptor: DeviceDescriptor;
}

export interface TestResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

export interface RequestOptions {
  readonly method?: string;
  readonly token?: string;
  readonly body?: unknown;
  /** A pre-encoded body (an admin form); sent verbatim with `contentType`. */
  readonly rawBody?: string;
  readonly contentType?: string;
  /** `manual` keeps a redirect visible instead of following it. */
  readonly redirect?: RequestRedirect;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface TestRelay {
  readonly url: string;
  readonly origin: string;
  readonly db: RelayDb;
  /** `RELAY_DATA_DIR`: the database, the backups and `admin.sock` live here. */
  readonly dataDir: string;
  readonly runtime: RelayRuntime;
  readonly server: RelayServer;
  /**
   * The same trust-state cache the server uses, so a test that writes ledger rows
   * straight into the database can invalidate it exactly as `reset-trust` does.
   */
  readonly trust: TrustCache;
  /** The clock the relay reads; tests move it instead of waiting. */
  setNow(ms: number): void;
  advance(ms: number): void;
  request(path: string, options?: RequestOptions): Promise<TestResponse>;
  close(): Promise<void>;
}

let testCounter = 0;

function scratchDir(): string {
  const base = process.env.PI_SCRATCH_DIR;
  if (base === undefined || base === "") throw new Error("PI_SCRATCH_DIR is not set");
  return base;
}

export async function startTestRelay(
  options: {
    openSignup?: boolean;
    trustProxy?: boolean;
    adminSecret?: string;
    adminUsername?: string;
    adminPath?: string;
      /** Extra configuration for this relay (vault quotas, for instance). */
    env?: NodeJS.ProcessEnv;
    /** A collector, so a test can read the log lines the relay wrote (§2.10). */
    log?: RelayLogger;
  } = {},
): Promise<TestRelay> {
  testCounter += 1;
  // Short on purpose: the admin socket lives inside this directory and a Unix
  // socket path has 104 bytes in total (`sun_path`), scratch directories are deep.
  const dataDir = join(mkdtempSync(join(scratchDir(), "rh-")), `d${testCounter}`);
  const testSchema: TestSchema = await createTestSchema();
  let clock = Date.parse(TEST_CREATED_AT);
  const env: NodeJS.ProcessEnv = {
    RELAY_PUBLIC_URL: TEST_ORIGIN,
    RELAY_DATA_DIR: dataDir,
    RELAY_DATABASE_URL: testSchema.databaseUrl,
    RELAY_DEV: "1",
    RELAY_OPEN_SIGNUP: options.openSignup === true ? "1" : "0",
    // A test client talks to an ephemeral port while signing the configured origin.
    RELAY_TRUST_PROXY: options.trustProxy === true ? "1" : "0",
    ...(options.adminSecret === undefined ? {} : { RELAY_ADMIN_SECRET: options.adminSecret }),
    ...(options.adminUsername === undefined ? {} : { RELAY_ADMIN_USERNAME: options.adminUsername }),
    ...(options.adminPath === undefined ? {} : { RELAY_ADMIN_PATH: options.adminPath }),
    ...options.env,
  };
  const base: RelayConfig = loadRelayConfig(env);
  const config: RelayConfig = { ...base, listen: { host: "127.0.0.1", port: 0 } };
  const runtime = await startRelay(config);
  const trust = createTrustCache(runtime.db);
  const server = createRelayServer({
    config,
    db: runtime.db,
    trust,
    now: () => clock,
    // Silent unless a test injects a collector: hundreds of log lines through the
    // test runner's stdout pipe would block the worker, not just slow it down.
    log: options.log ?? SILENT_LOGGER,
  });
  const address = await server.listen();
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    origin: config.publicOrigin,
    db: runtime.db,
    dataDir,
    runtime,
    server,
    trust,
    setNow: (ms) => {
      clock = ms;
    },
    advance: (ms) => {
      clock += ms;
    },
    request: (path, requestOptions) => request(url, path, requestOptions),
    async close() {
      await server.close();
      await runtime.close();
      await testSchema.drop();
      rmSync(join(dataDir, ".."), { recursive: true, force: true });
    },
  };
}

async function request(url: string, path: string, options: RequestOptions = {}): Promise<TestResponse> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  if (options.contentType !== undefined) headers["content-type"] = options.contentType;
  else if (options.body !== undefined) headers["content-type"] = "application/json";
  const payload =
    options.rawBody !== undefined
      ? options.rawBody
      : options.body === undefined
        ? undefined
        : JSON.stringify(options.body);
  const response = await fetch(`${url}${path}`, {
    method: options.method ?? (payload === undefined ? "GET" : "POST"),
    headers,
    body: payload,
    redirect: options.redirect ?? "follow",
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

/** The parsed body, with the shape the caller's schema declares. */
export function parse<T>(response: TestResponse): T {
  return JSON.parse(response.text) as T;
}

export function errorOf(response: TestResponse): { code: string; message: string; requestId?: string } {
  return parse<{ code: string; message: string; requestId?: string }>(response);
}

/** A device identity: Ed25519 signing key, a 32-byte noise key and an optional wrap key. */
export function createTestDevice(
  options: { label?: string; platform?: string; hostId?: string | null } = {},
): TestDevice {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const raw = new Uint8Array(spki.subarray(SPKI_PREFIX_LENGTH));
  const signPub = encodeBase64Url(raw);
  const now = randomBytes(32);
  const wrap = randomBytes(32);
  const descriptor: DeviceDescriptor = {
    deviceId: deviceIdFromSignPub(raw),
    label: options.label ?? "test device",
    platform: options.platform ?? "desktop",
    signPub,
    noisePub: encodeBase64Url(now),
    wrapPub: encodeBase64Url(wrap),
    hostId: options.hostId ?? null,
    createdAt: TEST_CREATED_AT,
  };
  return { deviceId: descriptor.deviceId, signPub, privateKey, signSeed: rawPrivateKey(privateKey), descriptor };
}

/** `signingBytes` over `content`, signed with the device's Ed25519 key. */
export function signContent(key: KeyObject, context: SigningContext, content: JcsValue): string {
  return encodeBase64Url(new Uint8Array(sign(null, signingBytes(context, content), key)));
}

/** The `{ descriptor, proof }` pair a login or registration carries (appendix D). */
export function loginDevice(device: TestDevice, relayOrigin: string, challenge: string): {
  descriptor: DeviceDescriptor;
  proof: { challenge: string; sig: string };
} {
  const sig = signContent(device.privateKey, SIGNING_CONTEXTS.login, {
    relayOrigin,
    deviceId: device.deviceId,
    challenge,
  });
  return { descriptor: device.descriptor, proof: { challenge, sig } };
}

/** A signed ledger entry over the content the relay verifies (appendix D). */
export function signEntry(device: TestDevice, unsigned: JcsValue): LedgerEntry {
  const sig = signContent(device.privateKey, SIGNING_CONTEXTS.ledger, unsigned);
  const entry = { ...(unsigned as Record<string, JcsValue>), sig };
  return entry as unknown as LedgerEntry;
}

/**
 * The content `pi-relay.wrap.v1` signs (appendix D): the wrap without `v`,
 * `ct`, `wrapper` and `sig`.
 */
export function wrapSigningContent(wrap: Omit<WrapObject, "sig">): WrapContent {
  return {
    account: wrap.account,
    vaultId: wrap.vaultId,
    generation: wrap.generation,
    recipient: wrap.recipient,
    enc: wrap.enc,
    ctHash: wrap.ctHash,
  };
}

/** A wrap object whose `sig` covers the appendix D content, signed with the wrapper's key. */
export function signWrap(device: TestDevice, wrap: Omit<WrapObject, "sig">): WrapObject {
  const sig = signContent(device.privateKey, SIGNING_CONTEXTS.wrap, wrapSigningContent(wrap));
  return { ...wrap, sig };
}

export interface Credentials {
  readonly email: string;
  readonly password: string;
}

export const TEST_PASSWORD = "correct horse battery";

/** An account with a device row and tokens, created through `POST /v1/auth/register`. */
export async function registerAccount(
  relay: TestRelay,
  device: TestDevice,
  options: { email?: string; password?: string } = {},
): Promise<{ tokens: TokenResponse; credentials: Credentials }> {
  const credentials: Credentials = {
    email: options.email ?? `user-${randomBytes(4).toString("hex")}@example.com`,
    password: options.password ?? TEST_PASSWORD,
  };
  const challenge = await takeChallenge(relay);
  const response = await relay.request("/v1/auth/register", {
    body: { email: credentials.email, password: credentials.password, device: loginDevice(device, relay.origin, challenge) },
  });
  if (response.status !== 200) throw new Error(`register failed: ${response.status} ${response.text}`);
  return { tokens: parse<TokenResponse>(response), credentials };
}

export async function takeChallenge(relay: TestRelay): Promise<string> {
  const response = await relay.request("/v1/auth/challenge", { method: "POST", body: {} });
  if (response.status !== 200) throw new Error(`challenge failed: ${response.status} ${response.text}`);
  return parse<{ challenge: string }>(response).challenge;
}

/** `POST /v1/auth/login` for `device`, with a fresh challenge. */
export async function login(
  relay: TestRelay,
  credentials: Credentials,
  device: TestDevice,
  options: { setupCode?: string; challenge?: string } = {},
): Promise<TestResponse> {
  const challenge = options.challenge ?? (await takeChallenge(relay));
  return relay.request("/v1/auth/login", {
    body: {
      email: credentials.email,
      password: credentials.password,
      ...(options.setupCode === undefined ? {} : { setupCode: options.setupCode }),
      device: loginDevice(device, relay.origin, challenge),
    },
  });
}

/** The genesis entry: the one that turns its device `active` (detailed design §2.6). */
export function genesisEntry(device: TestDevice, accountId: string, at = TEST_CREATED_AT): LedgerEntry {
  return signEntry(device, {
    v: 1,
    account: accountId,
    seq: 0,
    prev: null,
    at,
    kind: "genesis",
    signer: device.deviceId,
    body: { device: device.descriptor, vaultAccess: true },
  });
}

/** Append the genesis entry, which is what makes the account's device `active`. */
export async function openChain(relay: TestRelay, device: TestDevice, tokens: TokenResponse): Promise<void> {
  const response = await relay.request("/v1/ledger", {
    token: tokens.accessToken,
    body: { entry: genesisEntry(device, tokens.account.accountId), expectedHead: null },
  });
  if (response.status !== 200) throw new Error(`genesis failed: ${response.status} ${response.text}`);
}

/** `POST /v1/auth/login` proof for the device link, base64url (appendix D). */
export function linkAuth(device: TestDevice, relayOrigin: string, nonce: string): { sig: string } {
  return { sig: signContent(device.privateKey, SIGNING_CONTEXTS.link, { relayOrigin, deviceId: device.deviceId, nonce }) };
}
