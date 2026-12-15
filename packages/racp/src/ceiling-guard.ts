import type { Principal } from "@pi-harbor/agent-host";
import {
  effectiveRemotePermissionMode,
  isCeilingExempt,
  RacpError,
  type RacpPermissionMode,
  type RacpPolicy,
} from "@pi-harbor/shared";

function ceilingInput(principal: Principal, policy: RacpPolicy) {
  return {
    policy,
    pairedDevice: principal.pairedDevice ?? false,
    approverOverride: principal.approverOverride ?? false,
  };
}

export function clampDefaultMode(
  principal: Principal, hostDefault: RacpPermissionMode, policy: RacpPolicy,
): RacpPermissionMode {
  return effectiveRemotePermissionMode({ ...ceilingInput(principal, policy), sessionMode: hostDefault });
}

export function assertModeWithinCeiling(
  principal: Principal, requested: RacpPermissionMode | undefined, policy: RacpPolicy,
): void {
  if (requested === undefined || clampDefaultMode(principal, requested, policy) === requested) return;
  throw new RacpError("FORBIDDEN", "requested permission mode exceeds the Host ceiling", {
    details: { reason: "PERMISSION_MODE_ABOVE_CEILING", ceiling: policy.remoteMaxPermissionMode },
  });
}

export function defaultCreateMode(principal: Principal, policy: RacpPolicy): RacpPermissionMode | undefined {
  // Exempt clients retain native inheritance. RACP exposes an inherited mode as ask.
  if (isCeilingExempt(ceilingInput(principal, policy))) return undefined;
  return clampDefaultMode(principal, "ask", policy);
}
