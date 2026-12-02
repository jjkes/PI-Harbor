/**
 * Platform port for every cryptographic primitive the relay protocol needs.
 *
 * The protocol core calls this interface instead of importing `node:crypto`,
 * so the same code runs on Node (Desktop, relay-server) and Hermes (mobile).
 * Implementations are synchronous: both Node's crypto and the mobile noble
 * port expose synchronous primitives, and the Noise state machine is easier
 * to keep deterministic without promises.
 */
export interface CryptoProvider {
  randomBytes(n: number): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array;
  hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array;
  ed25519GenerateSeed(): Uint8Array;
  ed25519PublicKey(seed: Uint8Array): Uint8Array;
  ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array;
  ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  x25519PublicKey(privateKey: Uint8Array): Uint8Array;
  x25519(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array;
  /** Returns `ciphertext || 16-byte tag`. */
  aes256GcmSeal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array;
  /** Accepts `ciphertext || 16-byte tag`; returns null on authentication failure. */
  aes256GcmOpen(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Uint8Array | null;
}

/**
 * The subset of a WebSocket the relay client and connector need.
 *
 * Handler slots type their parameter as `never` on purpose. The client only
 * ever *assigns* these slots, and `never` is the one parameter type that also
 * admits the real implementations: `ws` puts a DOM type on
 * `onopen`/`onmessage`, which no structural `{ data }` shape can accept under
 * strict function variance. Handlers therefore annotate their own parameter;
 * the payloads are documented here and checked at each assignment site:
 * `onopen` gets the open event (unused), `onmessage` gets `{ data }` with a
 * string for JSON frames or `Uint8Array` for binary frames, `onerror` gets the
 * transport error (unused), `onclose` gets `{ code, reason }`.
 */
export interface WebSocketLike {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: never) => void) | null;
  onmessage: ((event: never) => void) | null;
  onerror: ((event: never) => void) | null;
  onclose: ((event: never) => void) | null;
}

export type WebSocketFactory = (url: string, protocols: string[]) => WebSocketLike;
