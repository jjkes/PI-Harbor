import { RELAY_CONFIG } from "../generated/relay-config";
import { type RelayBuildConfig, relayIsConfigured, resolveBuildRelayConfig } from "../platform/relay-config";

/*
 * The one place the app reads its build-time relay address. The generated
 * module is not committed; `pnpm --filter @pi-harbor/mobile build` writes it from
 * `config/relay.json` plus the build-time `PI_RELAY_*` overrides (§1.2).
 */

export const relayBuildConfig: RelayBuildConfig = resolveBuildRelayConfig(RELAY_CONFIG);

/** False when this build has no relay: the account surface then says so (§1.4). */
export const buildHasRelay: boolean = relayIsConfigured(relayBuildConfig);

/** What a read-only address field shows: the alias when the build set one. */
export function relayAddressLabel(config: RelayBuildConfig = relayBuildConfig): string | null {
  if (config.relayOrigin === null) return null;
  return config.displayName ?? config.relayOrigin;
}
