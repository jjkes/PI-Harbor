import { RacpError, type RacpErrorCode } from "@pi-harbor/shared";

export { RacpError };

export function racpError(
  code: RacpErrorCode | string,
  message: string,
  options?: { retriable?: boolean; details?: unknown },
): RacpError {
  return new RacpError(code, message, options);
}

export function isRacpError(value: unknown): value is RacpError {
  return value instanceof RacpError;
}
