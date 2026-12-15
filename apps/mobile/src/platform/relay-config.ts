/*
 * The relay address is fixed at build time and has no channel that could change
 * it (android app design §1.1): no setting, no deep link, no Intent extra, and
 * no environment read at runtime. `scripts/relay-config.mjs` is the single
 * authority that validates the value; this module re-checks what it received so
 * a hand-edited bundle is treated as unconfigured instead of connecting
 * somewhere unexpected (§1.3).
 */

export type RelayBuildConfig = {
  readonly relayOrigin: string | null;
  readonly displayName: string | null;
};

const DEV_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/;

/**
 * Build-time validation, mirroring `scripts/relay-config.mjs` (T-MC-01). This is
 * the runtime guard, not a second parser: the build has already refused
 * anything that gets here, so a mismatch means the bundle was tampered with.
 */
export function isValidRelayOrigin(value: string, { dev = __DEV__ }: { dev?: boolean } = {}): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // Origin only: no path, query, fragment, credentials, or trailing slash.
  if (url.origin !== value) return false;
  if (url.protocol === "https:") return true;
  return dev && DEV_ORIGIN.test(value);
}

/** The validated build configuration, or `null`s when this build has none. */
export function resolveBuildRelayConfig(
  generated: { readonly relayOrigin: string | null; readonly displayName: string | null },
  options: { dev?: boolean } = {},
): RelayBuildConfig {
  const origin = generated.relayOrigin;
  return Object.freeze({
    relayOrigin: origin !== null && isValidRelayOrigin(origin, options) ? origin : null,
    displayName: generated.displayName,
  });
}

/** True when the build has no usable relay: account calls then fail locally (§1.4). */
export function relayIsConfigured(config: RelayBuildConfig): boolean {
  return config.relayOrigin !== null;
}

