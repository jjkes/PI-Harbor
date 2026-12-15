import {
  AccountIdSchema,
  Bytes32Schema,
  BytesSchema,
  DeviceIdSchema,
  HostIdSchema,
  LedgerHeadSchema,
  LedgerRecordSchema,
  RelayOriginSchema,
  TimestampSchema,
} from "@pi-harbor/shared/relay";
import Type from "typebox";
import * as Value from "typebox/value";
import type { CryptoProvider } from "../protocol/crypto.js";
import { decodeBase64Url, decodeUtf8, encodeBase64Url } from "../protocol/encoding.js";
import { RelayError } from "./errors.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

/*
 * The account document: the one JSON file Main persists for the account client
 * (detailed design §3.5, §3.7). It holds the device identity, the encrypted
 * token blob, the local ledger copy, the pinned genesis hash and the hashes of
 * the entries this device signed. Nothing here is ever logged.
 */

/** The plaintext sealed by a `SecretProtector`; only Main can open it. */
export const ProtectedBlobSchema = Type.Object(
  { v: Type.Literal(1), nonce: BytesSchema, sealed: BytesSchema },
  { additionalProperties: false },
);
export type ProtectedBlob = Static<typeof ProtectedBlobSchema>;

/** Raw device keys, base64url. The private halves never leave Main (design §7.2). */
const identityFields = {
  deviceId: DeviceIdSchema,
  signSeed: Bytes32Schema,
  signPub: Bytes32Schema,
  noiseSecret: Bytes32Schema,
  noisePub: Bytes32Schema,
  platform: Type.String({ maxLength: 32 }),
  label: Type.String({ maxLength: 64 }),
  createdAt: TimestampSchema,
};

// Keep the original v1 record intact. A controller has neither half of a
// wrapping key; never accept partial key pairs as a valid stored identity.
export const StoredIdentitySchema = Type.Union([
  Type.Object(
    {
      ...identityFields,
      wrapSecret: Bytes32Schema,
      wrapPub: Bytes32Schema,
      hostId: Type.Union([HostIdSchema, Type.Null()]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { ...identityFields, wrapSecret: Type.Null(), wrapPub: Type.Null(), hostId: Type.Null() },
    { additionalProperties: false },
  ),
]);
export type StoredIdentity = Static<typeof StoredIdentitySchema>;

export const ACCOUNT_DOCUMENT_VERSION = 1;
/** Detailed design §2.6: the relay refuses an account with more than 1000 entries. */
export const MAX_LOCAL_RECORDS = 1000;

export const MAX_WITHDRAWAL_RECEIPTS = 64;
export const WithdrawalReceiptSchema = Type.Object(
  {
    deviceId: DeviceIdSchema,
    withdrawalId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" }),
  },
  { additionalProperties: false },
);

const WithdrawalSchema = Type.Object(
  {
    withdrawalId: Type.String({ pattern: "^[A-Za-z0-9_-]{21}[AQgw]$" }),
    targetDeviceId: DeviceIdSchema,
    reason: Type.Union([Type.Literal("signed_out"), Type.Literal("sharing_disabled")]),
    createdAt: TimestampSchema,
    attempts: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  },
  { additionalProperties: false },
);

const WithdrawalStateSchema = Type.Object(
  {
    accountId: AccountIdSchema,
    genesisHash: Bytes32Schema,
    localDeviceId: DeviceIdSchema,
    pending: Type.Array(WithdrawalSchema, { maxItems: MAX_LOCAL_RECORDS }),
    received: Type.Array(WithdrawalReceiptSchema, { maxItems: MAX_WITHDRAWAL_RECEIPTS }),
  },
  { additionalProperties: false },
);
export type WithdrawalState = Static<typeof WithdrawalStateSchema>;

export const AccountDocumentSchema = Type.Object(
  {
    v: Type.Literal(ACCOUNT_DOCUMENT_VERSION),
    relayOrigin: RelayOriginSchema,
    email: Type.Union([Type.String({ minLength: 3, maxLength: 254 }), Type.Null()]),
    accountId: Type.Union([AccountIdSchema, Type.Null()]),
    identity: Type.Union([StoredIdentitySchema, Type.Null()]),
    /** Encrypted access/refresh token pair; `null` when signed out. */
    tokens: Type.Union([ProtectedBlobSchema, Type.Null()]),
    /** Pinned at genesis; a different hash means the account was rebuilt. */
    genesisHash: Type.Union([Bytes32Schema, Type.Null()]),
    /** The head the local copy reaches; re-derived from `records` on load. */
    head: Type.Union([LedgerHeadSchema, Type.Null()]),
    /** The local ledger copy (detailed design §3.7). */
    records: Type.Array(LedgerRecordSchema, { maxItems: MAX_LOCAL_RECORDS }),
    /**
     * `entryHash` of every entry this device signed, recorded before the
     * `POST /v1/ledger` that appends it (detailed design §3.5, §3.7).
     */
    ownSigned: Type.Array(Bytes32Schema, { maxItems: MAX_LOCAL_RECORDS }),
    /**
     * `true` while a device that joined with the recovery key still owes the
     * review (detailed design §3.9). A restart before that confirmation stays in
     * `recoveryReview`: being listed on the chain is not consent to resume
     * sharing from a device the user has not looked at yet.
     */
    reviewPending: Type.Optional(Type.Boolean()),
    /** Absent means off. A control grant never changes this Host's sharing choice. */
    sharing: Type.Optional(Type.Object({
      accountId: AccountIdSchema,
      genesisHash: Bytes32Schema,
      localDeviceId: DeviceIdSchema,
      hostId: HostIdSchema,
    }, { additionalProperties: false })),
    /** Local consent is scoped to this chain and Host, not to account membership. */
    controlGrants: Type.Optional(Type.Array(Type.Object({
      accountId: AccountIdSchema,
      genesisHash: Bytes32Schema,
      localDeviceId: DeviceIdSchema,
      hostId: HostIdSchema,
      deviceId: DeviceIdSchema,
      signPub: Bytes32Schema,
      noisePub: Bytes32Schema,
    }, { additionalProperties: false }), { maxItems: MAX_LOCAL_RECORDS })),
    /** Preserve pending withdrawals and receipt history across sign-out and account switches. */
    withdrawals: Type.Optional(Type.Array(WithdrawalStateSchema, { maxItems: MAX_LOCAL_RECORDS })),
    updatedAt: TimestampSchema,
  },
  { additionalProperties: false },
);
export type AccountDocument = Static<typeof AccountDocumentSchema>;

/**
 * Persistence port for the account document. `read` returns `null` when
 * nothing has been saved yet; `write` replaces the whole document atomically.
 * Both may run on any platform, so the file implementation stays in
 * `../node.ts`.
 */
export interface AccountStorePort {
  read(): Promise<AccountDocument | null>;
  write(document: AccountDocument): Promise<void>;
}

/** In-memory store for tests and for a Main that keeps its own file (design §5.3). */
export interface MemoryAccountStore extends AccountStorePort {
  peek(): AccountDocument | null;
}

export function memoryAccountStore(initial: AccountDocument | null = null): MemoryAccountStore {
  let document = initial;
  return {
    read: async () => document,
    write: async (next) => {
      document = next;
    },
    peek: () => document,
  };
}

export function emptyAccountDocument(relayOrigin: string, nowIso: string): AccountDocument {
  return {
    v: ACCOUNT_DOCUMENT_VERSION,
    relayOrigin,
    email: null,
    accountId: null,
    identity: null,
    tokens: null,
    genesisHash: null,
    head: null,
    records: [],
    ownSigned: [],
    updatedAt: nowIso,
  };
}

/**
 * One async operation at a time, in call order. Everything that mutates the
 * account state runs through one of these, so no two writes interleave
 * (detailed design §3.13).
 */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    // Keep the chain alive but never let a rejection poison the next caller.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export interface AccountDocumentsOptions {
  relayOrigin: string;
  now: () => number;
}

/**
 * The single writer of the account document. It caches the parsed document,
 * serialises writes, stamps `updatedAt`, and refuses a document that belongs
 * to another relay: identities are per relay origin, and reusing another
 * relay's device keys would sign a login proof for the wrong origin.
 */
export class AccountDocuments {
  private readonly queue = new SerialQueue();
  private loaded = false;
  private document: AccountDocument | null = null;

  constructor(
    private readonly store: AccountStorePort,
    private readonly options: AccountDocumentsOptions,
  ) {}

  async load(): Promise<AccountDocument | null> {
    return this.queue.run(async () => {
      if (this.loaded) return this.document;
      const stored = await this.store.read();
      this.loaded = true;
      if (stored === null) {
        this.document = null;
        return null;
      }
      if (!Value.Check(AccountDocumentSchema, stored)) {
        throw new RelayError({
          code: "RELAY_INTERNAL",
          message: "the stored account document does not match account.v1",
        });
      }
      if (stored.relayOrigin !== this.options.relayOrigin) {
        throw new RelayError({
          code: "RELAY_ORIGIN_MISMATCH",
          message: `the stored account belongs to ${stored.relayOrigin}, not ${this.options.relayOrigin}`,
        });
      }
      this.document = stored;
      return stored;
    });
  }

  current(): AccountDocument | null {
    return this.document;
  }

  /** Apply `fn` and persist the result; resolves with the persisted document. */
  async update(fn: (document: AccountDocument) => AccountDocument): Promise<AccountDocument> {
    return this.queue.run(async () => {
      const base = this.document ?? emptyAccountDocument(this.options.relayOrigin, this.isoNow());
      const next = fn(base);
      const stamped: AccountDocument = { ...next, updatedAt: this.isoNow() };
      if (!Value.Check(AccountDocumentSchema, stamped)) {
        throw new RelayError({ code: "RELAY_INTERNAL", message: "refusing to persist an invalid account document" });
      }
      await this.store.write(stamped);
      this.loaded = true;
      this.document = stamped;
      return stamped;
    });
  }

  private isoNow(): string {
    return new Date(this.options.now()).toISOString();
  }
}

/**
 * Encrypts the token blob before it reaches disk. Main implements this with
 * Electron `safeStorage` (protection `"os"`); `"fallback"` is reported
 * truthfully so the UI can warn (detailed design §5, §7.2).
 */
export interface SecretProtector {
  readonly protection: "os" | "fallback";
  protect(name: string, plaintext: Uint8Array): Promise<Uint8Array>;
  /** Returns `null` when the sealed bytes cannot be opened. */
  unprotect(name: string, sealed: Uint8Array): Promise<Uint8Array | null>;
}

const GCM_NONCE_BYTES = 12;
const UTF8 = new TextEncoder();

/**
 * AES-256-GCM protector over the injected `CryptoProvider`. It is used when no
 * OS keystore is available and by the Node entry point; `protection` stays
 * `"fallback"` there because the key file is not an OS secret store.
 */
export function cryptoSecretProtector(
  crypto: CryptoProvider,
  key: Uint8Array,
  protection: "os" | "fallback" = "fallback",
): SecretProtector {
  if (key.length !== 32) throw new RangeError("a secret protector key is 32 bytes");
  return {
    protection,
    async protect(name, plaintext) {
      const nonce = crypto.randomBytes(GCM_NONCE_BYTES);
      // The sealed value is `nonce || ciphertext || tag`, so `unprotect` is
      // self-contained and the caller never has to store the nonce separately.
      return concat(nonce, crypto.aes256GcmSeal(key, nonce, UTF8.encode(name), plaintext));
    },
    async unprotect(name, sealed) {
      const nonce = sealed.subarray(0, GCM_NONCE_BYTES);
      const body = sealed.subarray(GCM_NONCE_BYTES);
      if (nonce.length !== GCM_NONCE_BYTES || body.length <= 16) return null;
      return crypto.aes256GcmOpen(key, nonce, UTF8.encode(name), body);
    },
  };
}

/** Names the token blob is sealed under; changing it invalidates stored tokens. */
export const TOKEN_BLOB_NAME = "pi-relay.tokens.v1";

/** The in-memory token pair. Access tokens live only in memory (design §3.5). */
export const StoredTokensSchema = Type.Object(
  {
    accessToken: Type.String({ minLength: 1, maxLength: 128 }),
    refreshToken: Type.String({ minLength: 1, maxLength: 128 }),
    accessExpiresAt: TimestampSchema,
    refreshExpiresAt: TimestampSchema,
  },
  { additionalProperties: false },
);
export type StoredTokens = Static<typeof StoredTokensSchema>;

/** Seal tokens for the document. The sealed bytes are what reaches disk. */
export async function sealTokens(protector: SecretProtector, tokens: StoredTokens): Promise<ProtectedBlob> {
  const plaintext = UTF8.encode(JSON.stringify(tokens));
  const sealed = await protector.protect(TOKEN_BLOB_NAME, plaintext);
  const nonce = sealed.subarray(0, GCM_NONCE_BYTES);
  const body = sealed.subarray(GCM_NONCE_BYTES);
  return { v: 1, nonce: encodeBase64Url(nonce), sealed: encodeBase64Url(body) };
}

/** Open the token blob, or `null` when it was sealed with another key. */
export async function openTokens(protector: SecretProtector, blob: ProtectedBlob): Promise<StoredTokens | null> {
  const nonce = decodeBase64Url(blob.nonce);
  const body = decodeBase64Url(blob.sealed);
  if (nonce === null || body === null) return null;
  const opened = await protector.unprotect(TOKEN_BLOB_NAME, concat(nonce, body));
  if (opened === null) return null;
  // Hermes has no `TextDecoder`: decode with the shared helper and treat an
  // unreadable blob like one sealed with another key.
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(opened));
  } catch {
    return null;
  }
  return Value.Check(StoredTokensSchema, parsed) ? parsed : null;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
