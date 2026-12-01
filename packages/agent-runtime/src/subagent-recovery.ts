/**
 * Failure recovery for Team delegates (ADR 0352).
 *
 * A Team delegate whose provider failure outlasts the provider retry budget is
 * retried on the same model a bounded number of times after a longer pause,
 * then continues on the next model in its chain, which ends on the
 * coordinator's own model. Every attempt keeps the run's history, so tool
 * calls that already completed are never replayed.
 */

import type { RuntimeProviderConfig } from "./provider-binding.js";
import { isTransientProviderRetryCode } from "./provider-retry.js";

/** Same-model attempts after the provider retry budget is exhausted. */
export const SUBAGENT_SAME_MODEL_RECOVERY_ATTEMPTS = 2;

/** Pause before each same-model attempt, in order. */
export const SUBAGENT_RECOVERY_DELAYS_MS: readonly number[] = [10_000, 30_000];

/** Pause before same-model attempt `attempt` (1-based). */
export function subagentRecoveryDelayMs(attempt: number): number {
  const last = SUBAGENT_RECOVERY_DELAYS_MS.length - 1;
  const index = Math.min(Math.max(attempt - 1, 0), last);
  return SUBAGENT_RECOVERY_DELAYS_MS[index] ?? 0;
}

/**
 * Whether re-sending to the same model after a pause can succeed: rate limits
 * and transient transport or gateway failures. Authorization, quota, bad
 * requests, missing models, and context overflow fail the same way on every
 * attempt, so they move straight to the next model. So does a provider error
 * that names a status below 500: the classifier keeps such statuses retriable
 * for the provider's own retries, but a 409 or a redirect answers the same way
 * after a pause.
 */
export function isSameModelRecoverable(error: {
  code: string;
  retriable: boolean;
  details?: { providerStatus?: number | undefined } | undefined;
}): boolean {
  if (!error.retriable) return false;
  if (error.code === "PROVIDER_RATE_LIMITED") return true;
  if (!isTransientProviderRetryCode(error.code)) return false;
  if (error.code !== "PROVIDER_ERROR") return true;
  const status = error.details?.providerStatus;
  return status === undefined || status >= 500;
}

/** Longest provider message a recovery notice quotes. */
const MAX_NOTICE_REASON_CHARS = 300;

/**
 * The transcript row and report line for one same-model attempt. It is
 * written before the pause, so it says the retry is still ahead: a Stop during
 * the pause must not read as a retry that happened.
 */
export function sameModelRecoveryNotice(input: {
  model: string;
  error: { code: string; message: string };
  attempt: number;
  delayMs: number;
}): string {
  const trimmed = input.error.message.trim().replace(/[.\s]+$/, "");
  const reason =
    trimmed.length > MAX_NOTICE_REASON_CHARS
      ? `${trimmed.slice(0, MAX_NOTICE_REASON_CHARS - 1)}…`
      : trimmed;
  const seconds = Math.round(input.delayMs / 1000);
  return `Model ${input.model} failed (${input.error.code}): ${reason}. Waiting ${seconds}s before retrying the same model (attempt ${input.attempt} of ${SUBAGENT_SAME_MODEL_RECOVERY_ATTEMPTS}).`;
}

export type SubagentFallbackModel = {
  key: string;
  provider?: RuntimeProviderConfig;
};

/**
 * End a Team delegate's fallback chain on the coordinator's own model
 * (ADR 0352), unless that model is already the primary or already listed.
 */
export function withCoordinatorFallback(
  primary: RuntimeProviderConfig,
  fallbacks: readonly SubagentFallbackModel[],
  coordinator: RuntimeProviderConfig,
): SubagentFallbackModel[] {
  const identity = (provider: RuntimeProviderConfig) =>
    `${provider.id}/${provider.modelId}`;
  const target = identity(coordinator);
  const listed = fallbacks.some(
    (entry) => entry.provider !== undefined && identity(entry.provider) === target,
  );
  if (identity(primary) === target || listed) return [...fallbacks];
  return [...fallbacks, { key: target, provider: coordinator }];
}
