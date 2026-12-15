import {
  type DeviceDescriptor,
  type LedgerAck,
  type LedgerEntry,
  LedgerEntrySchema,
  type LedgerHead,
  type LedgerRecord,
  type PairingAccept,
  type PairingJoin,
  type PairingState,
  type PairingStatus,
  type RelayDevice,
  SIGNING_CONTEXTS,
  type TokenResponse,
  type UnsignedLedgerEntry,
  type WrapObject,
  WrapObjectSchema,
} from "@pi-harbor/shared/relay";
import * as Value from "typebox/value";
import { createNodeSigningPort } from "../src/node.js";
import type { FetchLike } from "../src/account/transport.js";
import type { WebSocketFactory } from "../src/protocol/crypto.js";
import type { VaultHostPort } from "../src/account/vault-rotator.js";
import {
  cryptoSecretProtector,
  type MemoryAccountStore,
  memoryAccountStore,
  type SecretProtector,
} from "../src/account/store.js";
import { DefaultAccountService, type AccountSnapshot, type RecoveryWrapPort } from "../src/account/service.js";
import { emptyAccountDocument } from "../src/account/store.js";
import { type DeviceIdentity, toStoredIdentity } from "../src/account/identity.js";
import { encodeBase64Url } from "../src/protocol/encoding.js";
import { deviceIdFromSignPub, entryHash } from "../src/protocol/index.js";
import { verifyContent } from "../src/protocol/signing.js";
import { verifyStrict } from "../src/protocol/ed25519-strict.js";
import { encodeBase64Url as encode } from "../src/protocol/encoding.js";
import { decodeBase64Url } from "../src/protocol/encoding.js";
import { nodeCrypto } from "../src/protocol/node-crypto.js";

/*
 * A fake relay and a service harness for the account tests. The relay is a
 * plain `fetch` implementation with an in-memory model of the HTTP surface in
 * `packages/shared/src/relay/http.ts`; signatures flow through the real Node
 * crypto so the login proof and the ledger entries are genuinely signed.
 */

export const TEST_ORIGIN = "https://relay.test";
export const TEST_ACCOUNT = "AAECAwQFBgcICQoLDA0ODw";
export const TEST_EMAIL = "user@example.test";
export const TEST_PASSWORD = "password123";
export const BASE_TIME = "2026-12-01T08:00:00.000Z";

export class FakeClock {
  private time: number;

  constructor(start = BASE_TIME) {
    this.time = Date.parse(start);
  }

  now = (): number => this.time;

  advance(milliseconds: number): void {
    this.time += milliseconds;
  }

  iso(offsetMs = 0): string {
    return new Date(this.time + offsetMs).toISOString();
  }
}

export interface TestDevice {
  readonly seed: Uint8Array;
  readonly signPub: Uint8Array;
  readonly descriptor: DeviceDescriptor;
}

/** A device identity built straight from a seed, for entries the service did not sign. */
export function testDevice(seedByte: number, label: string): TestDevice {
  const seed = Uint8Array.from({ length: 32 }, (_, index) => (seedByte + index) & 255);
  const signPub = nodeCrypto.ed25519PublicKey(seed);
  return {
    seed,
    signPub,
    descriptor: {
      deviceId: deviceIdFromSignPub(signPub, nodeCrypto),
      label,
      platform: "test",
      signPub: encode(signPub),
      noisePub: encode(nodeCrypto.x25519PublicKey(seed)),
      wrapPub: encode(nodeCrypto.x25519PublicKey(seed)),
      hostId: "host_test",
      createdAt: BASE_TIME,
    },
  };
}

export interface ForeignEntryInput {
  account: string;
  seq: number;
  prev: string | null;
  at: string;
  signer: string;
  kind: UnsignedLedgerEntry["kind"];
  body: Record<string, unknown>;
}

/** Build and sign an entry outside the ledger client. */
export function foreignEntry(seed: Uint8Array, input: ForeignEntryInput): LedgerEntry {
  const unsigned = { v: 1, ...input } as unknown as UnsignedLedgerEntry;
  const entry: unknown = {
    ...unsigned,
    sig: createNodeSigningPort().sign(seed, SIGNING_CONTEXTS.ledger, unsigned),
  };
  if (!Value.Check(LedgerEntrySchema, entry)) throw new Error("the test built an invalid ledger entry");
  return entry;
}

export function genesisFor(device: TestDevice, at = BASE_TIME): LedgerEntry {
  return foreignEntry(device.seed, {
    account: TEST_ACCOUNT,
    seq: 0,
    prev: null,
    at,
    signer: device.descriptor.deviceId,
    kind: "genesis",
    body: { device: device.descriptor, vaultAccess: true },
  });
}

/**
 * `RelayDevice.relayState` is declared as `Type.TUnion<Type.TLiteral<...>[]>`:
 * with an array instead of a tuple typebox infers `never` for the static type,
 * so a value can only be produced through one cast. Reported against
 * `packages/shared/src/relay/http.ts`.
 */
function relayStateValue(state: "pending" | "active" | "blocked"): RelayDevice["relayState"] {
  return state as unknown as RelayDevice["relayState"];
}

interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
}

/** How long a mailbox lives (§3.8): five minutes from creation. */
const PAIRING_TTL_MS = 5 * 60_000;

/** One pairing mailbox: what the relay records and nothing more (§8.5). */
export interface FakeMailbox {
  pairingId: string;
  state: PairingState;
  expiresAt: string;
  join?: PairingJoin;
  accept?: PairingAccept;
}

/** The mailbox as the relay reports it. */
function pairingStatusOf(mailbox: FakeMailbox): PairingStatus {
  return {
    pairingId: mailbox.pairingId,
    state: mailbox.state,
    expiresAt: mailbox.expiresAt,
    ...(mailbox.join === undefined ? {} : { join: mailbox.join }),
    ...(mailbox.accept === undefined ? {} : { accept: mailbox.accept }),
  };
}

/**
 * The fake relay. It models only what the account client calls, and it checks
 * the login proof exactly like the real relay (detailed design §2.5).
 */
export class FakeRelay {
  readonly origin = TEST_ORIGIN;
  accountId = TEST_ACCOUNT;
  records: LedgerRecord[] = [];
  devices = new Map<string, RelayDevice>();
  /** Pairing mailboxes by id (§2.7); the MACs are stored opaque. */
  pairings = new Map<string, FakeMailbox>();
  /** Wrapped vault keys by `vaultId/recipient` (`/v1/vaults/{vaultId}/keys/{recipient}`). */
  wraps = new Map<string, WrapObject>();
  /** Vault ids passed to `DELETE /v1/vaults/{vaultId}`, in order. */
  deletedVaults: string[] = [];
  requests: RecordedRequest[] = [];
  refreshCalls = 0;
  loginCalls = 0;
  appendCalls = 0;
  logoutCalls = 0;
  /** Reject this many upcoming appends with 409 before accepting one. */
  pendingConflicts = 0;
  /** Runs before a canned conflict, so a test can inject another device's entry. */
  onBeforeConflict: (() => void) | null = null;
  /** Makes the next login answer with a body that is not a `TokenResponse`. */
  malformedLogin = false;

  private refreshGate: Promise<void> | null = null;
  private openRefreshGate: (() => void) | null = null;
  private access = new Set<string>();
  private refresh = new Set<string>();
  private rotated = new Set<string>();
  private challenges = new Set<string>();
  private serial = 0;

  constructor(private readonly clock: FakeClock) {}

  head(): LedgerHead | null {
    const last: LedgerRecord | undefined = this.records[this.records.length - 1];
    if (last === undefined) return null;
    return { seq: last.entry.seq, headHash: entryHash(last.entry, nodeCrypto) };
  }

  inject(entry: LedgerEntry): void {
    this.records.push({ entry, relayAppendedAt: this.clock.iso() });
  }

  revokeAll(): void {
    this.access.clear();
    this.refresh.clear();
  }

  /** Every access token stops validating; the refresh family stays alive. */
  expireAccess(): void {
    this.access.clear();
  }

  /** Accept `token` as a valid access token without a login. */
  grantAccess(token = "pra_test"): void {
    this.access.add(token);
  }

  /** Hold refresh answers until `resumeRefresh()`, to observe single-flight. */
  pauseRefresh(): void {
    this.refreshGate = new Promise<void>((resolve) => {
      this.openRefreshGate = resolve;
    });
  }

  resumeRefresh(): void {
    this.openRefreshGate?.();
    this.openRefreshGate = null;
    this.refreshGate = null;
  }

  /** Make the current refresh token look already used, so the next refresh is a replay. */
  forceReplay(): void {
    for (const token of this.refresh) {
      this.refresh.delete(token);
      this.rotated.add(token);
      return;
    }
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    this.requests.push({ method, path: `${url.pathname}${url.search}`, headers });
    const body: unknown = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    if (url.pathname === "/v1/auth/refresh" && this.refreshGate !== null) await this.refreshGate;
    return this.route(method, url, body);
  };

  private route(method: string, url: URL, body: unknown): Response {
    const path = url.pathname;
    if (method === "GET" && path === "/v1/info") {
      return json(200, { protocol: "pi-relay.v1", origin: this.origin, openSignup: false });
    }
    if (method === "POST" && path === "/v1/auth/challenge") {
      const challenge = encodeBase64Url(nodeCrypto.randomBytes(32));
      this.challenges.add(challenge);
      return json(200, { challenge, expiresAt: this.clock.iso(60_000) });
    }
    if (method === "POST" && path === "/v1/auth/login") return this.login(body);
    if (method === "POST" && path === "/v1/auth/refresh") return this.refreshToken(body);
    if (method === "POST" && path === "/v1/auth/logout") {
      this.logoutCalls += 1;
      if (!this.authorized()) return unauthorized();
      this.revokeAll();
      return empty(204);
    }
    if (method === "POST" && path === "/v1/auth/password") {
      return this.authorized() ? empty(204) : unauthorized();
    }
    if (method === "GET" && path === "/v1/devices") {
      if (!this.authorized()) return unauthorized();
      return json(200, { devices: [...this.devices.values()] });
    }
    if (method === "PATCH" && path === "/v1/devices/self") {
      return this.authorized() ? empty(204) : unauthorized();
    }
    if (method === "DELETE" && path.startsWith("/v1/devices/")) {
      return this.authorized() ? empty(204) : unauthorized();
    }
    if (method === "GET" && path === "/v1/ledger") {
      return this.authorized() ? this.page(url) : unauthorized();
    }
    if (method === "POST" && path === "/v1/ledger") {
      return this.authorized() ? this.append(url, body) : unauthorized();
    }
    if (method === "POST" && path === "/v1/ledger/acks") {
      return this.authorized() ? empty(204) : unauthorized();
    }
    if (method === "GET" && path === "/v1/ledger/acks") {
      if (!this.authorized()) return unauthorized();
      return json(200, { acks: [] satisfies LedgerAck[] });
    }
    const pairing = this.pairingRoute(method, path, body);
    if (pairing !== null) return pairing;
    const vault = this.vaultRoute(method, path, body);
    if (vault !== null) return vault;
    return json(404, { code: "RELAY_NOT_FOUND", message: `no route for ${method} ${path}` });
  }

  /**
   * The vault key store (§2.9): `PUT`/`GET /v1/vaults/{vaultId}/keys/{recipient}`
   * and `DELETE /v1/vaults/{vaultId}`. The fake checks only that the caller is
   * signed in and that a wrap belongs to the path it is stored under.
   */
  private vaultRoute(method: string, path: string, body: unknown): Response | null {
    const keys = /^\/v1\/vaults\/([^/]+)\/keys\/([^/]+)$/.exec(path);
    if (keys !== null) {
      if (!this.authorized()) return unauthorized();
      const vaultId = decodeURIComponent(keys[1] ?? "");
      const recipient = decodeURIComponent(keys[2] ?? "");
      const key = `${vaultId}/${recipient}`;
      if (method === "PUT") {
        const wrap = body as WrapObject;
        if (!Value.Check(WrapObjectSchema, wrap) || wrap.vaultId !== vaultId || wrap.recipient !== recipient) {
          return json(403, { code: "VAULT_KEY_UNTRUSTED", message: "the wrapped key belongs to another vault or recipient" });
        }
        this.wraps.set(key, wrap);
        return empty(204);
      }
      if (method === "GET") {
        const wrap = this.wraps.get(key);
        if (wrap === undefined) return json(404, { code: "RELAY_NOT_FOUND", message: "there is no wrapped key for that recipient" });
        return json(200, wrap);
      }
      return null;
    }
    const single = /^\/v1\/vaults\/([^/]+)$/.exec(path);
    if (single !== null && method === "DELETE") {
      if (!this.authorized()) return unauthorized();
      const vaultId = decodeURIComponent(single[1] ?? "");
      this.deletedVaults.push(vaultId);
      for (const key of [...this.wraps.keys()]) {
        if (key.startsWith(`${vaultId}/`)) this.wraps.delete(key);
      }
      return empty(204);
    }
    return null;
  }

  /**
   * The pairing surface (§2.7, §8.5): five routes and an opaque mailbox. Which
   * device may touch a mailbox is enforced by the relay server; here the point
   * is the client's own sequence, so only an unknown id is refused.
   */
  private pairingRoute(method: string, path: string, body: unknown): Response | null {
    if (path !== "/v1/pairings" && !path.startsWith("/v1/pairings/")) return null;
    if (!this.authorized()) return unauthorized();
    if (method === "POST" && path === "/v1/pairings") {
      const { pairingId } = body as { pairingId: string };
      if (this.pairings.has(pairingId)) {
        return json(409, { code: "PAIRING_EXPIRED", message: "the mailbox id is already in use" });
      }
      const created: FakeMailbox = {
        pairingId,
        state: "created",
        expiresAt: this.clock.iso(PAIRING_TTL_MS),
      };
      this.pairings.set(pairingId, created);
      return json(200, pairingStatusOf(created));
    }
    const match = /^\/v1\/pairings\/([^/]+)(?:\/(join|accept))?$/.exec(path);
    if (match === null) return json(404, { code: "RELAY_NOT_FOUND", message: `no route for ${method} ${path}` });
    const mailbox = this.pairings.get(decodeURIComponent(match[1] ?? ""));
    if (mailbox === undefined) return json(404, { code: "PAIRING_EXPIRED", message: "no such mailbox" });
    const action = match[2];
    if (method === "POST" && action === "join") {
      mailbox.join = body as PairingJoin;
      mailbox.state = "joined";
      return json(200, pairingStatusOf(mailbox));
    }
    if (method === "POST" && action === "accept") {
      mailbox.accept = body as PairingAccept;
      mailbox.state = "accepted";
      return json(200, pairingStatusOf(mailbox));
    }
    if (action === undefined && method === "GET") return json(200, pairingStatusOf(mailbox));
    if (action === undefined && method === "DELETE") {
      mailbox.state = "closed";
      return json(200, pairingStatusOf(mailbox));
    }
    return json(404, { code: "RELAY_NOT_FOUND", message: `no route for ${method} ${path}` });
  }

  private login(body: unknown): Response {
    this.loginCalls += 1;
    const request = body as {
      device: { descriptor: DeviceDescriptor; proof: { challenge: string; sig: string } };
    };
    const { descriptor, proof } = request.device;
    if (!this.challenges.delete(proof.challenge)) return unauthorized();
    const publicKey = decodeBase64Url(descriptor.signPub, 32);
    const valid =
      publicKey !== null &&
      verifyContent(
        nodeCrypto,
        SIGNING_CONTEXTS.login,
        { relayOrigin: this.origin, deviceId: descriptor.deviceId, challenge: proof.challenge },
        publicKey,
        proof.sig,
      );
    if (!valid) return unauthorized();
    if (this.malformedLogin) return json(200, { ok: true });

    const created = this.clock.iso();
    const existing = this.devices.get(descriptor.deviceId);
    this.devices.set(descriptor.deviceId, {
      deviceId: descriptor.deviceId,
      label: descriptor.label,
      platform: descriptor.platform,
      signPub: descriptor.signPub,
      noisePub: descriptor.noisePub,
      wrapPub: descriptor.wrapPub,
      hostId: descriptor.hostId,
      relayState: relayStateValue(this.records.length === 0 ? "pending" : "active"),
      sharing: false,
      createdAt: existing?.createdAt ?? created,
      lastSeenAt: created,
      clientVersion: null,
    });
    const tokens = this.issue();
    const response: TokenResponse = {
      ...tokens,
      account: { accountId: this.accountId, setupPending: this.records.length === 0 },
      device: { relayState: relayStateValue(this.records.length === 0 ? "pending" : "active") },
      ledgerHead: this.head(),
    };
    return json(200, response);
  }

  private refreshToken(body: unknown): Response {
    this.refreshCalls += 1;
    const token = (body as { refreshToken: string }).refreshToken;
    if (this.rotated.has(token) || !this.refresh.has(token)) {
      // Replay or unknown family: the whole family is revoked (design §2.5).
      this.revokeAll();
      return unauthorized();
    }
    this.refresh.delete(token);
    this.rotated.add(token);
    const tokens = this.issue();
    const response: TokenResponse = {
      ...tokens,
      account: { accountId: this.accountId, setupPending: this.records.length === 0 },
      device: { relayState: relayStateValue("active") },
      ledgerHead: this.head(),
    };
    return json(200, response);
  }

  private page(url: URL): Response {
    const after = Number(url.searchParams.get("after") ?? "0");
    const records = this.records.filter((record) => record.entry.seq >= after);
    const page = records.slice(0, 200);
    return json(200, { records: page, head: this.head(), more: records.length > page.length });
  }

  private append(url: URL, body: unknown): Response {
    this.appendCalls += 1;
    const request = body as { entry: LedgerEntry; expectedHead: string | null };
    if (this.pendingConflicts > 0) {
      this.pendingConflicts -= 1;
      this.onBeforeConflict?.();
      this.onBeforeConflict = null;
      return json(409, { code: "LEDGER_CONFLICT", message: "the head moved" });
    }
    const head = this.head();
    if (request.expectedHead !== (head === null ? null : head.headHash)) {
      return json(409, { code: "LEDGER_CONFLICT", message: "the head moved" });
    }
    if (request.entry.seq !== this.records.length) {
      return json(409, { code: "LEDGER_CONFLICT", message: "the head moved" });
    }
    const relayAppendedAt = this.clock.iso();
    this.records.push({ entry: request.entry, relayAppendedAt });
    const next = this.head();
    if (next === null) throw new Error("the relay just appended an entry but has no head");
    return json(200, {
      seq: request.entry.seq,
      entryHash: entryHash(request.entry, nodeCrypto),
      head: next,
      relayAppendedAt,
    });
  }

  private authorized(): boolean {
    const header = this.requests[this.requests.length - 1]?.headers ?? {};
    const value = readAuth(header);
    return value !== null && this.access.has(value);
  }

  private issue(): { accessToken: string; refreshToken: string; accessExpiresAt: string; refreshExpiresAt: string } {
    this.serial += 1;
    const accessToken = `pra_${this.serial}`;
    const refreshToken = `prr_${this.serial}`;
    this.access.add(accessToken);
    this.refresh.add(refreshToken);
    return {
      accessToken,
      refreshToken,
      accessExpiresAt: this.clock.iso(15 * 60_000),
      refreshExpiresAt: this.clock.iso(30 * 24 * 60 * 60_000),
    };
  }
}

function readAuth(headers: Record<string, string>): string | null {
  const direct = headers.authorization ?? headers.Authorization;
  if (direct === undefined) return null;
  return direct.startsWith("Bearer ") ? direct.slice("Bearer ".length) : null;
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function empty(status: number): Response {
  return new Response(null, { status });
}

export function unauthorized(): Response {
  return json(401, { code: "RELAY_AUTH_REQUIRED", message: "not signed in" });
}

function requireBytes(text: string | null): Uint8Array {
  const bytes = text === null ? null : decodeBase64Url(text, 32);
  if (bytes === null) throw new Error("the test device has no 32-byte key");
  return bytes;
}

/** A full `DeviceIdentity` for a harness device, so the ledger can sign with it. */
export function identityFromDevice(device: TestDevice): DeviceIdentity {
  return {
    deviceId: device.descriptor.deviceId,
    signSeed: device.seed,
    signPub: device.signPub,
    noiseSecret: device.seed,
    noisePub: requireBytes(device.descriptor.noisePub),
    wrapSecret: device.seed,
    wrapPub: requireBytes(device.descriptor.wrapPub),
    hostId: device.descriptor.hostId,
    platform: device.descriptor.platform,
    label: device.descriptor.label,
    createdAt: device.descriptor.createdAt,
  };
}

export interface AccountHarness {
  relay: FakeRelay;
  clock: FakeClock;
  store: MemoryAccountStore;
  protector: SecretProtector;
  service: DefaultAccountService;
  snapshots: AccountSnapshot[];
  accessTokens: string[];
}

export function createAccountHarness(
  options: {
    hostId?: string | null;
    platform?: string;
    identity?: TestDevice;
    /** Share one relay between two services, as two devices of one account do. */
    relay?: FakeRelay;
    /** A socket factory, so the device link opens and `pairing.event` can arrive. */
    sockets?: WebSocketFactory;
    /** Where the recovery wrapping public key comes from (§3.9). */
    recoveryWrap?: RecoveryWrapPort;
    /** host-core's `configSync.account.*` port; absent disables the vault flows. */
    vaultHost?: VaultHostPort;
  } = {},
): AccountHarness {
  const clock = new FakeClock();
  const relay = options.relay ?? new FakeRelay(clock);
  const store = memoryAccountStore(
    options.identity === undefined
      ? null
      : {
          ...emptyAccountDocument(TEST_ORIGIN, BASE_TIME),
          identity: toStoredIdentity(identityFromDevice(options.identity)),
        },
  );
  const protector = cryptoSecretProtector(nodeCrypto, Uint8Array.from({ length: 32 }, (_, index) => index));
  const snapshots: AccountSnapshot[] = [];
  const accessTokens: string[] = [];
  const service = new DefaultAccountService({
    relayOrigin: TEST_ORIGIN,
    store,
    protector,
    crypto: nodeCrypto,
    signing: createNodeSigningPort(),
    platform: options.platform ?? "test",
    hostId: options.hostId ?? "host_test",
    deviceLabel: "Test Desktop",
    fetch: relay.fetch,
    now: clock.now,
    ...(options.sockets === undefined ? {} : { sockets: options.sockets }),
    ...(options.recoveryWrap === undefined ? {} : { recoveryWrap: options.recoveryWrap }),
    ...(options.vaultHost === undefined ? {} : { vaultHost: options.vaultHost }),
  });
  service.onChange((snapshot) => snapshots.push(snapshot));
  service.onAccessToken((event) => accessTokens.push(event.token));
  return { relay, clock, store, protector, service, snapshots, accessTokens };
}

/** True when `signature` is a valid Ed25519 signature of `message` by `publicKey`. */
export function signatureValid(publicKey: Uint8Array, message: Uint8Array, signature: string): boolean {
  const bytes = decodeBase64Url(signature, 64);
  return bytes !== null && verifyStrict(publicKey, message, bytes, nodeCrypto);
}
