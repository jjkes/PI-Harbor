import type { SigningPort } from "@pi-harbor/relay-client/account";
import { signContent } from "@pi-harbor/relay-client/protocol";

import { nobleCrypto } from "./crypto-noble";

/*
 * Appendix D signing on Hermes (android app design §3.3): the same port Desktop
 * fills from `node:crypto`, backed by noble. The signature and framing come from
 * the shared core, so the app cannot sign a different byte string than Desktop
 * or the relay verifies.
 */
export function createNobleSigningPort(): SigningPort {
  return {
    sign(seed, context, content) {
      return signContent(nobleCrypto, seed, context, content);
    },
  };
}
