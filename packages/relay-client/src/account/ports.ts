import type { SigningContent, SigningContext } from "@pi-harbor/shared/relay";

/**
 * Appendix D signing, injected as a port.
 *
 * The account client never imports `node:crypto`: every signature it produces
 * goes through this interface, so Electron renderer, Node and the mobile port
 * can share the same code. `../node.ts` supplies the Node implementation
 * (detailed design §3.2).
 */
export interface SigningPort {
  /** Sign `content` for `context` with the Ed25519 seed of a device identity. */
  sign<C extends SigningContext>(seed: Uint8Array, context: C, content: SigningContent<C>): string;
}
