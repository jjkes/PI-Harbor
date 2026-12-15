import type { CryptoProvider } from "../protocol/crypto.js";

const EMPTY = new Uint8Array(0);
const KEY_BYTES = 32;
const TAG_BYTES = 16;
const MAX_MESSAGE = 65535;
const HS1_OVERHEAD = 2 * KEY_BYTES + 2 * TAG_BYTES;
const HS2_OVERHEAD = KEY_BYTES + TAG_BYTES;
// Noise revision 34: this protocol name fits in HASHLEN, so pad rather than hash it.
const INITIAL_HASH = new Uint8Array(KEY_BYTES);
INITIAL_HASH.set(new TextEncoder().encode("Noise_IK_25519_AESGCM_SHA256"));

export interface NoiseCipher {
  seal(plaintext: Uint8Array): Uint8Array;
  open(ciphertext: Uint8Array): Uint8Array;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function checked(bytes: Uint8Array | null, min: number, max = min): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length < min || bytes.length > max) throw new Error("Invalid Noise input");
  return bytes;
}

function handshake<T>(step: () => T): T {
  try {
    return step();
  } catch {
    // Do not expose provider-specific errors or which authentication check failed.
    throw new Error("E2E_HANDSHAKE_FAILED");
  }
}

/** Consume the continuation before processing untrusted input, even on failure. */
function once<T>(step: (input: Uint8Array) => T): (input: Uint8Array) => T {
  let pending: typeof step | undefined = step;
  return (input) => {
    const finish = pending;
    pending = undefined;
    if (!finish) throw new Error("E2E_HANDSHAKE_FAILED");
    return handshake(() => finish(input));
  };
}

class CipherState {
  private counter = 0n;

  constructor(
    private readonly crypto: CryptoProvider,
    private readonly key: Uint8Array,
  ) {}

  private nonce(): Uint8Array {
    // AESGCM uses four zero bytes then a big-endian uint64. All ones is reserved for Rekey.
    if (this.counter >= 0xffffffffffffffffn) throw new Error("Noise counter exhausted");
    const bytes = new Uint8Array(12);
    const view = new DataView(bytes.buffer);
    view.setUint32(4, Number(this.counter >> 32n));
    view.setUint32(8, Number(this.counter & 0xffffffffn));
    this.counter += 1n;
    return bytes;
  }

  seal(aad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    checked(plaintext, 0, MAX_MESSAGE - TAG_BYTES);
    return checked(this.crypto.aes256GcmSeal(this.key, this.nonce(), aad, plaintext), plaintext.length + TAG_BYTES);
  }

  open(aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    checked(ciphertext, TAG_BYTES, MAX_MESSAGE);
    return checked(this.crypto.aes256GcmOpen(this.key, this.nonce(), aad, ciphertext), ciphertext.length - TAG_BYTES);
  }
}

function transport(send: CipherState, receive: CipherState): NoiseCipher {
  let closed = false;
  function record(step: () => Uint8Array): Uint8Array {
    if (closed) throw new Error("E2E_RECORD_INVALID");
    try {
      return step();
    } catch {
      closed = true;
      throw new Error("E2E_RECORD_INVALID");
    }
  }
  return {
    seal: (plaintext) => record(() => send.seal(EMPTY, plaintext)),
    open: (ciphertext) => record(() => receive.open(EMPTY, ciphertext)),
  };
}

class SymmetricState {
  private hash: Uint8Array = INITIAL_HASH;
  private chainingKey: Uint8Array = INITIAL_HASH;
  private cipher: CipherState | undefined;

  constructor(
    private readonly crypto: CryptoProvider,
    prologue: Uint8Array,
    responderPublic: Uint8Array,
  ) {
    this.mixHash(prologue);
    this.mixHash(checked(responderPublic, KEY_BYTES)); // <- s (pre-message)
  }

  mixHash(data: Uint8Array): void {
    this.hash = checked(this.crypto.sha256(concat(this.hash, data)), KEY_BYTES);
  }

  private derive(input: Uint8Array): [Uint8Array, Uint8Array] {
    // Noise HKDF(ck, input, 2) is RFC 5869 with empty info and two SHA-256 blocks.
    const output = checked(this.crypto.hkdfSha256(input, this.chainingKey, EMPTY, 2 * KEY_BYTES), 2 * KEY_BYTES);
    return [output.subarray(0, KEY_BYTES), output.subarray(KEY_BYTES)];
  }

  mixDh(privateKey: Uint8Array, publicKey: Uint8Array): void {
    const secret = checked(this.crypto.x25519(privateKey, publicKey), KEY_BYTES);
    let nonzero = 0;
    for (const byte of secret) nonzero |= byte;
    if (nonzero === 0) throw new Error("Invalid X25519 result");
    const [next, key] = this.derive(secret);
    this.chainingKey = next;
    this.cipher = new CipherState(this.crypto, key);
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    if (!this.cipher) throw new Error("Missing Noise key");
    const ciphertext = this.cipher.seal(this.hash, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    if (!this.cipher) throw new Error("Missing Noise key");
    const plaintext = this.cipher.open(this.hash, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(initiator: boolean): NoiseCipher {
    const [first, second] = this.derive(EMPTY);
    const outbound = new CipherState(this.crypto, first);
    const inbound = new CipherState(this.crypto, second);
    return initiator ? transport(outbound, inbound) : transport(inbound, outbound);
  }
}

/** IK initiator. Only known-answer tests should supply an ephemeral private key. */
export function initiateNoise(
  crypto: CryptoProvider,
  localPrivate: Uint8Array,
  remotePublic: Uint8Array,
  prologue: Uint8Array,
  payload: Uint8Array,
  ephemeralPrivate?: Uint8Array,
) {
  return handshake(() => {
    checked(payload, 0, MAX_MESSAGE - HS1_OVERHEAD);
    const state = new SymmetricState(crypto, prologue, remotePublic);
    const local = new Uint8Array(checked(localPrivate, KEY_BYTES));
    const ephemeral = new Uint8Array(checked(ephemeralPrivate ?? crypto.randomBytes(KEY_BYTES), KEY_BYTES));
    // -> e, es, s, ss
    const e = checked(crypto.x25519PublicKey(ephemeral), KEY_BYTES);
    state.mixHash(e);
    state.mixDh(ephemeral, remotePublic);
    const s = state.encryptAndHash(checked(crypto.x25519PublicKey(local), KEY_BYTES));
    state.mixDh(local, remotePublic);
    const hs1 = concat(e, s, state.encryptAndHash(payload));
    return {
      hs1,
      finish: once((hs2) => {
        checked(hs2, HS2_OVERHEAD, MAX_MESSAGE);
        // <- e, ee, se
        const peer = hs2.subarray(0, KEY_BYTES);
        state.mixHash(peer);
        state.mixDh(ephemeral, peer);
        state.mixDh(local, peer);
        return { payload: state.decryptAndHash(hs2.subarray(KEY_BYTES)), cipher: state.split(true) };
      }),
    };
  });
}

/** Check the authenticated remote static key against the local trust ledger before calling finish. */
export function respondNoise(
  crypto: CryptoProvider,
  localPrivate: Uint8Array,
  prologue: Uint8Array,
  hs1: Uint8Array,
  ephemeralPrivate?: Uint8Array,
) {
  return handshake(() => {
    checked(hs1, HS1_OVERHEAD, MAX_MESSAGE);
    checked(localPrivate, KEY_BYTES);
    const state = new SymmetricState(crypto, prologue, crypto.x25519PublicKey(localPrivate));
    // -> e, es, s, ss
    const peer = new Uint8Array(hs1.subarray(0, KEY_BYTES));
    state.mixHash(peer);
    state.mixDh(localPrivate, peer);
    const payloadOffset = HS1_OVERHEAD - TAG_BYTES;
    const remote = state.decryptAndHash(hs1.subarray(KEY_BYTES, payloadOffset));
    state.mixDh(localPrivate, remote);
    const payload = state.decryptAndHash(hs1.subarray(payloadOffset));
    const ephemeral = new Uint8Array(checked(ephemeralPrivate ?? crypto.randomBytes(KEY_BYTES), KEY_BYTES));
    return {
      remotePublic: new Uint8Array(remote),
      payload,
      finish: once((reply) => {
        checked(reply, 0, MAX_MESSAGE - HS2_OVERHEAD);
        // <- e, ee, se
        const e = checked(crypto.x25519PublicKey(ephemeral), KEY_BYTES);
        state.mixHash(e);
        state.mixDh(ephemeral, peer);
        state.mixDh(ephemeral, remote);
        const hs2 = concat(e, state.encryptAndHash(reply));
        return { hs2, cipher: state.split(false) };
      }),
    };
  });
}
