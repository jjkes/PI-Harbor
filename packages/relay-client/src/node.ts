/*
 * `@pi-harbor/relay-client/node`: the Node implementation of every port the
 * account client needs (detailed design §3.1). Desktop Main and relay tooling
 * import this entry; the renderer and the mobile app must not.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  type AccountDocument,
  AccountDocumentSchema,
  type AccountStorePort,
  cryptoSecretProtector,
  type SecretProtector,
} from "./account/store.js";
import type { SigningPort } from "./account/ports.js";
import type { WebSocketFactory, WebSocketLike } from "./protocol/crypto.js";
import * as Value from "typebox/value";
import { nodeCrypto } from "./protocol/node-crypto.js";
import { signContent } from "./protocol/signing.js";

export { nodeCrypto } from "./protocol/node-crypto.js";
export { constantTimeEqual } from "./protocol/node-crypto.js";
/*
 * The `KeyObject` adapters are Node-only, so `./protocol` no longer exports
 * them: the mobile app has no `KeyObject` and must not be able to reach the
 * `node:crypto` key import (detailed design §3.3, T-MC-10).
 */
export {
  ed25519PrivateKeyFromRaw,
  ed25519PublicKeyFromRaw,
  rawPrivateKey,
  rawPublicKey,
  x25519PrivateKeyFromRaw,
  x25519PublicKeyFromRaw,
} from "./protocol/node-keys.js";

/** Appendix D signing with Node's Ed25519 (detailed design §3.2). Stateless: the seed is per call. */
export function createNodeSigningPort(): SigningPort {
  return {
    sign(seed, context, content) {
      return signContent(nodeCrypto, seed, context, content);
    },
  };
}

/**
 * Opens one link socket: `new WebSocket(url, protocols)` on Node's `ws`, the
 * runtime's global `WebSocket` on React Native. An opener keeps the injection
 * free of constructor overloading — `@types/ws` declares `constructor(address:
 * null)` as a second overload, which no `(url: string, ...)` type can accept.
 */
export type WebSocketOpener = (url: string, protocols: string[]) => WebSocketLike;

/**
 * The `WebSocketFactory` the device link needs (detailed design §2.8): Node
 * uses `ws`, so the opener is injected instead of adding a dependency to this
 * package. Main passes one that calls `ws`; the mobile port passes the global
 * the runtime already provides.
 */
export function createWebSocketFactory(open: WebSocketOpener): WebSocketFactory {
  return (url, protocols) => open(url, [...protocols]);
}

/**
 * The account document on disk: one JSON file, mode 0600, replaced through a
 * temporary file and `rename` so a crash never leaves a half-written document
 * (detailed design §3.5, §5.3).
 */
export function fileAccountStore(path: string): AccountStorePort {
  return {
    async read() {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if (isMissingFile(error)) return null;
        throw error;
      }
      const parsed: unknown = JSON.parse(text);
      if (!Value.Check(AccountDocumentSchema, parsed)) {
        throw new Error(`${path} does not hold an account.v1 document`);
      }
      return parsed satisfies AccountDocument;
    },
    async write(document) {
      const directory = dirname(path);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, path);
    },
  };
}

/**
 * A protector with a 32-byte key file next to the account document. It is not
 * an OS keystore, so it reports `"fallback"`; Main should pass the Electron
 * `safeStorage` implementation instead (detailed design §3.5).
 */
export async function fileSecretProtector(keyPath: string): Promise<SecretProtector> {
  const key = await readOrCreateKey(keyPath);
  return cryptoSecretProtector(nodeCrypto, key, "fallback");
}

async function readOrCreateKey(path: string): Promise<Uint8Array> {
  try {
    const existing = await readFile(path);
    if (existing.length !== 32) throw new Error(`${path} does not hold a 32-byte key`);
    return new Uint8Array(existing);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    const created = nodeCrypto.randomBytes(32);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, created, { mode: 0o600 });
    return created;
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
