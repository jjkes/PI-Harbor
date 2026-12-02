import type { TokenResponse } from "@pi-harbor/shared/relay";
import { isRelayError, RelayError } from "./errors.js";
import { type AccountDocuments, openTokens, type SecretProtector, type StoredTokens, sealTokens } from "./store.js";

/** Refresh once the access token has less than a minute left (design §3.6). */
export const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;

export interface AccessTokenEvent {
  readonly token: string;
  readonly expiresAt: string;
}

export interface TokenManagerOptions {
  documents: AccountDocuments;
  protector: SecretProtector;
  /** Performs `POST /v1/auth/refresh`. */
  refreshWith: (refreshToken: string) => Promise<TokenResponse>;
  now: () => number;
  /** Main forwards the token to host-core (detailed design §5, §6.6). */
  onAccessToken?: (event: AccessTokenEvent) => void;
  /** The token family is gone: revoked, replayed, or expired. */
  onSignedOut?: (reason: "revoked") => void;
}

/**
 * The token manager.
 *
 * Access and refresh tokens live in memory; only the sealed blob reaches disk,
 * and the rotated refresh token is persisted before the new access token is
 * handed out (detailed design §3.5, §3.6). Refreshes are single-flight: two
 * concurrent 401s share one `POST /v1/auth/refresh`, so a rotated refresh
 * token is never replayed by our own retry.
 */
export class TokenManager {
  private tokens: StoredTokens | null = null;
  private revoked = false;
  private refreshing: Promise<string | null> | null = null;

  constructor(private readonly options: TokenManagerOptions) {}

  /** Load the sealed token blob from the account document, if any. */
  async hydrate(): Promise<void> {
    const blob = this.options.documents.current()?.tokens ?? null;
    if (blob === null) {
      this.tokens = null;
      return;
    }
    // A blob that cannot be opened (rotated protection key, corrupt file) is
    // treated as no tokens at all; the caller then moves to `signedOut`.
    this.tokens = await openTokens(this.options.protector, blob);
  }

  /** Drop the in-memory copy without touching storage (`dispose`). */
  forget(): void {
    this.tokens = null;
    this.revoked = false;
    this.refreshing = null;
  }

  /** The token to attach right now, without refreshing. `null` when signed out. */
  currentAccessToken(): string | null {
    return this.tokens?.accessToken ?? null;
  }

  accessExpiresAt(): string | null {
    return this.tokens?.accessExpiresAt ?? null;
  }

  refreshExpiresAt(): string | null {
    return this.tokens?.refreshExpiresAt ?? null;
  }

  /** True once the family is revoked; the service is `signedOut` and stays there. */
  isRevoked(): boolean {
    return this.revoked;
  }

  /** Adopt the token pair a login or refresh returned, persisting it first. */
  async adopt(response: TokenResponse): Promise<void> {
    const tokens: StoredTokens = {
      accessToken: response.accessToken,
      refreshToken: response.refreshToken,
      accessExpiresAt: response.accessExpiresAt,
      refreshExpiresAt: response.refreshExpiresAt,
    };
    await this.persist(tokens);
    this.revoked = false;
    this.tokens = tokens;
    this.options.onAccessToken?.({ token: tokens.accessToken, expiresAt: tokens.accessExpiresAt });
  }

  /** Drop the tokens locally, keeping the device identity (sign-out). */
  async clear(): Promise<void> {
    this.tokens = null;
    this.revoked = false;
    await this.persist(null);
  }

  /**
   * The access token to use for a request, refreshing first when it is within
   * `ACCESS_TOKEN_REFRESH_MARGIN_MS` of expiry. Throws when signed out.
   */
  async ensureFresh(): Promise<string> {
    const tokens = this.requireTokens();
    if (!this.expiringSoon(tokens)) return tokens.accessToken;
    const refreshed = await this.refreshOnce();
    if (refreshed === null) throw signedOutError();
    return refreshed;
  }

  /**
   * Called after a 401 on an authenticated request. One refresh is shared by
   * every concurrent caller; `null` means the caller must stop (signed out).
   */
  async refreshAfterUnauthorized(): Promise<string | null> {
    if (this.revoked) return null;
    return this.refreshOnce();
  }

  private requireTokens(): StoredTokens {
    if (this.revoked) throw signedOutError();
    if (this.tokens === null) throw signedOutError();
    return this.tokens;
  }

  private expiringSoon(tokens: StoredTokens): boolean {
    const expiresAt = Date.parse(tokens.accessExpiresAt);
    if (!Number.isFinite(expiresAt)) return true;
    return expiresAt - this.options.now() <= ACCESS_TOKEN_REFRESH_MARGIN_MS;
  }

  private refreshOnce(): Promise<string | null> {
    if (this.refreshing !== null) return this.refreshing;
    const started = this.refresh().finally(() => {
      if (this.refreshing === started) this.refreshing = null;
    });
    this.refreshing = started;
    return started;
  }

  private async refresh(): Promise<string | null> {
    const current = this.tokens;
    if (current === null) {
      await this.revoke();
      return null;
    }
    let response: TokenResponse;
    try {
      response = await this.options.refreshWith(current.refreshToken);
    } catch (error) {
      // 401 is a revoked family or a replayed refresh token; both end the
      // session. Everything else (offline, 5xx) stays an error for the caller.
      if (isRelayError(error) && (error.httpStatus === 401 || error.code === "RELAY_AUTH_REQUIRED")) {
        await this.revoke();
        return null;
      }
      throw error;
    }
    await this.adopt(response);
    return response.accessToken;
  }

  private async revoke(): Promise<void> {
    this.revoked = true;
    this.tokens = null;
    await this.persist(null);
    this.options.onSignedOut?.("revoked");
  }

  private async persist(tokens: StoredTokens | null): Promise<void> {
    const blob = tokens === null ? null : await sealTokens(this.options.protector, tokens);
    await this.options.documents.update((document) => ({ ...document, tokens: blob }));
  }
}

export function signedOutError(): RelayError {
  return new RelayError({ code: "RELAY_AUTH_REQUIRED", message: "the relay session has ended" });
}
