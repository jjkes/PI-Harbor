export interface RelayConfig {
  readonly relayOrigin: string | null;
  readonly displayName: string | null;
}

export class RelayConfigError extends Error {}

export function validateRelayOrigin(value: unknown, options?: { dev?: boolean }): string | null;
export function validateDisplayName(value: unknown): string | null;
export function resolveRelayConfig(options?: {
  root?: string;
  env?: Readonly<Record<string, string | undefined>>;
  dev?: boolean;
}): RelayConfig;
export function renderRelayConfigModule(config: RelayConfig): string;
