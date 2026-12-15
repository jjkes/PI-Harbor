import {
  type AccountStorePort,
  DefaultAccountService,
  type FetchLike,
} from "@pi-harbor/relay-client/account";
import type { WebSocketFactory } from "@pi-harbor/relay-client/protocol";

import { nobleCrypto } from "../../platform/crypto-noble";
import { type KeystoreBridge, keystoreSecretProtector } from "../../platform/keystore";
import { createNobleSigningPort } from "../../platform/signing-port";

/*
 * The account layer on the phone (android app design §3.4, §4).
 *
 * It builds the same `DefaultAccountService` Desktop builds, with three mobile
 * rules applied before it exists:
 *
 * 1. no build-time relay → the surface says so and nothing is sent (§1.4);
 * 2. no usable Android Keystore → sign-in is refused rather than weakened (§3.4);
 * 3. the phone is never a Host, so it is created with `hostId: null` (§4.1).
 */

export const MOBILE_PLATFORM = "android";

export type AccountStartupFailure = "relay_not_configured" | "keystore_unavailable";

export type AccountStartup =
  | { readonly ok: true; readonly service: DefaultAccountService }
  | { readonly ok: false; readonly reason: AccountStartupFailure };

export type AccountSessionDeps = {
  /** The build-time origin; `null` when this package has no relay (§1.4). */
  readonly relayOrigin: string | null;
  readonly keystore: KeystoreBridge;
  readonly store: AccountStorePort;
  /** The label a fresh device identity gets; the user can rename it on Desktop. */
  readonly deviceLabel: string;
  /** Read on every `presence.set`; A-13's switch owns the value (§4.4). */
  readonly sharing: () => boolean;
  readonly fetch?: FetchLike;
  /** Absent disables the device link: no presence, no routes (§3.10). */
  readonly sockets?: WebSocketFactory;
  readonly now?: () => number;
};

export async function startAccountSession(deps: AccountSessionDeps): Promise<AccountStartup> {
  // Nothing to talk to: fail before any side effect, and do not touch the keystore.
  if (deps.relayOrigin === null) return { ok: false, reason: "relay_not_configured" };
  if (!(await deps.keystore.available())) return { ok: false, reason: "keystore_unavailable" };

  const service = new DefaultAccountService({
    relayOrigin: deps.relayOrigin,
    store: deps.store,
    protector: keystoreSecretProtector(deps.keystore),
    crypto: nobleCrypto,
    signing: createNobleSigningPort(),
    platform: MOBILE_PLATFORM,
    identityMode: "controlOnly",
    deviceLabel: deps.deviceLabel,
    sharing: deps.sharing,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.sockets === undefined ? {} : { sockets: deps.sockets }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });

  return { ok: true, service };
}

/**
 * A-13's "allow controlling remote sessions" switch (§4.4). Opening it is the
 * default after joining, but the screen asks once before the value flips; the
 * switch itself only holds the flag the account service reads.
 */
export type SharingSwitch = {
  isEnabled(): boolean;
  setEnabled(enabled: boolean): void;
};

export function createSharingSwitch(initial = false): SharingSwitch {
  let enabled = initial;
  return {
    isEnabled: () => enabled,
    setEnabled(next) {
      enabled = next;
    },
  };
}
