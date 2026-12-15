import {
  type AckList,
  AckListSchema,
  type AckRequest,
  AckRequestSchema,
  type ChallengeResponse,
  ChallengeResponseSchema,
  type ControlCodeCreateRequest,
  ControlCodeCreateRequestSchema,
  type ControlCodeCreateResponse,
  ControlCodeCreateResponseSchema,
  type ControlCodeRedeemRequest,
  ControlCodeRedeemRequestSchema,
  type ControlCodeRedeemResponse,
  ControlCodeRedeemResponseSchema,
  type DeviceListResponse,
  DeviceListResponseSchema,
  type DeviceSelfPatch,
  DeviceSelfPatchSchema,
  type InfoResponse,
  InfoResponseSchema,
  type LedgerAppendResponse,
  LedgerAppendResponseSchema,
  LedgerAppendRequestSchema,
  type LedgerEntry,
  LedgerEntrySchema,
  type LedgerPage,
  LedgerPageSchema,
  ledgerPageQuery,
  type LoginRequest,
  LoginRequestSchema,
  type PasswordRequest,
  PasswordRequestSchema,
  type RegisterRequest,
  RegisterRequestSchema,
  type RefreshRequest,
  RefreshRequestSchema,
  type TokenResponse,
  TokenResponseSchema,
  DeviceIdSchema,
  PairingAcceptRequestSchema,
  type PairingAcceptRequest,
  PairingCreateRequestSchema,
  type PairingCreateRequest,
  PairingIdSchema,
  PairingJoinRequestSchema,
  type PairingJoinRequest,
  PairingStatusSchema,
  type PairingStatus,
  RecoveryRecipientSchema,
  VaultIdSchema,
  type WrapObject,
  WrapObjectSchema,
  WrapRecipientSchema,
  type AccountCapabilities,
  AccountCapabilitiesSchema,
  type DirectedPairingAuthorizeRequest,
  DirectedPairingAuthorizeRequestSchema,
  type DirectedPairingAuthorizeResponse,
  DirectedPairingAuthorizeResponseSchema,
  type DirectedPairingCreateRequest,
  DirectedPairingCreateRequestSchema,
  type DirectedPairingRespondRequest,
  DirectedPairingRespondRequestSchema,
  type DirectedPairingResultRequest,
  DirectedPairingResultRequestSchema,
  DirectedRequestIdSchema,
  type DirectedRequestList,
  DirectedRequestListSchema,
  type DirectedResult,
  DirectedResultSchema,
  type PasswordResetRequest,
  PasswordResetRequestSchema,
} from "@pi-harbor/shared/relay";
import type { Static, TSchema } from "typebox";
import * as Value from "typebox/value";
import { invalidRequest, isRelayError } from "./errors.js";
import type { RelayTransport } from "./transport.js";

/*
 * One method per endpoint of the relay's HTTP surface (detailed design §2.4,
 * §3.6). Every request body is checked against the shared schema before it is
 * sent, and every response is checked by the transport before it is returned:
 * a relay that drifts from `pi-relay.v1` fails loudly instead of corrupting
 * the account state.
 */

function checked<T extends TSchema>(schema: T, value: unknown, what: string): Static<T> {
  if (!Value.Check(schema, value)) throw invalidRequest(`${what} does not match the pi-relay.v1 schema`);
  return value;
}

export class RelayAccountClient {
  constructor(private readonly transport: RelayTransport) {}

  /** `GET /v1/info` — protocol, origin and whether sign-up is open. */
  info(): Promise<InfoResponse> {
    return this.transport.json({ method: "GET", path: "/v1/info", response: InfoResponseSchema });
  }

  /** `POST /v1/auth/challenge` — a 32-byte value the login proof signs. */
  challenge(): Promise<ChallengeResponse> {
    return this.transport.json({ method: "POST", path: "/v1/auth/challenge", response: ChallengeResponseSchema });
  }

  /** `POST /v1/auth/register` — only when the relay runs with open sign-up. */
  register(request: RegisterRequest): Promise<TokenResponse> {
    checked(RegisterRequestSchema, request, "register request");
    return this.transport.json({
      method: "POST",
      path: "/v1/auth/register",
      body: request,
      response: TokenResponseSchema,
    });
  }

  /** `POST /v1/auth/login` — email, password, optional setup code and the device proof. */
  login(request: LoginRequest): Promise<TokenResponse> {
    checked(LoginRequestSchema, request, "login request");
    return this.transport.json({ method: "POST", path: "/v1/auth/login", body: request, response: TokenResponseSchema });
  }

  /** `POST /v1/auth/refresh` — rotates the family; replay revokes it (design §2.5). */
  refresh(refreshToken: string): Promise<TokenResponse> {
    const request: RefreshRequest = checked(RefreshRequestSchema, { refreshToken }, "refresh request");
    return this.transport.json({
      method: "POST",
      path: "/v1/auth/refresh",
      body: request,
      response: TokenResponseSchema,
    });
  }

  /** `POST /v1/auth/logout` — revokes this device's token family. */
  async logout(): Promise<void> {
    await this.transport.void({ method: "POST", path: "/v1/auth/logout", auth: true });
  }

  /** `POST /v1/auth/password` — revokes the token families of other devices. */
  async changePassword(request: PasswordRequest): Promise<void> {
    checked(PasswordRequestSchema, request, "password request");
    await this.transport.void({ method: "POST", path: "/v1/auth/password", body: request, auth: true });
  }

  /** `GET /v1/devices` — pending devices only see themselves (design §2.4). */
  devices(): Promise<DeviceListResponse> {
    return this.transport.json({ method: "GET", path: "/v1/devices", auth: true, response: DeviceListResponseSchema });
  }

  /** `PATCH /v1/devices/self` — platform and client version; the label lives in the ledger. */
  async patchSelf(patch: DeviceSelfPatch): Promise<void> {
    checked(DeviceSelfPatchSchema, patch, "device self patch");
    await this.transport.void({ method: "PATCH", path: "/v1/devices/self", body: patch, auth: true });
  }

  /** `DELETE /v1/devices/{deviceId}` — clears a pending device row. */
  async deleteDevice(deviceId: string): Promise<void> {
    const id = checked(DeviceIdSchema, deviceId, "deviceId");
    await this.transport.void({ method: "DELETE", path: `/v1/devices/${encodeURIComponent(id)}`, auth: true });
  }

  /** `GET /v1/ledger?after=<seq>` — at most 200 records per page. */
  ledger(after: number): Promise<LedgerPage> {
    return this.transport.json({
      method: "GET",
      path: ledgerPageQuery(after),
      auth: true,
      response: LedgerPageSchema,
    });
  }

  /** `POST /v1/ledger` — appends one signed entry against the expected head. */
  append(entry: LedgerEntry, expectedHead: string | null): Promise<LedgerAppendResponse> {
    const signed = checked(LedgerEntrySchema, entry, "ledger entry");
    const body = checked(LedgerAppendRequestSchema, { entry: signed, expectedHead }, "ledger append request");
    return this.transport.json({ method: "POST", path: "/v1/ledger", body, auth: true, response: LedgerAppendResponseSchema });
  }

  /** `POST /v1/ledger/acks` — this device confirms it applied `seq`. */
  async postAck(ack: AckRequest): Promise<void> {
    checked(AckRequestSchema, ack, "ledger ack");
    await this.transport.void({ method: "POST", path: "/v1/ledger/acks", body: ack, auth: true });
  }

  /** `GET /v1/ledger/acks` — every device's latest ack, to be verified locally. */
  acks(): Promise<AckList> {
    return this.transport.json({ method: "GET", path: "/v1/ledger/acks", auth: true, response: AckListSchema });
  }

  /*
   * Pairing (detailed design §2.7). The relay carries the three messages and
   * knows nothing else: `mac1`/`mac2` are opaque to it, and the mailbox id is
   * the only name either side uses.
   */

  createControlCode(request: ControlCodeCreateRequest): Promise<ControlCodeCreateResponse> {
    const body = checked(ControlCodeCreateRequestSchema, request, "control code create request");
    return this.transport.json({
      method: "POST",
      path: "/v1/control-codes",
      body,
      auth: true,
      response: ControlCodeCreateResponseSchema,
    });
  }

  redeemControlCode(request: ControlCodeRedeemRequest): Promise<ControlCodeRedeemResponse> {
    const body = checked(ControlCodeRedeemRequestSchema, request, "control code redeem request");
    return this.transport.json({
      method: "POST",
      path: "/v1/control-codes/redeem",
      body,
      auth: true,
      response: ControlCodeRedeemResponseSchema,
    });
  }

  /** `POST /v1/pairings` — a trusted device opens a mailbox. */
  createPairing(request: PairingCreateRequest): Promise<PairingStatus> {
    const body = checked(PairingCreateRequestSchema, request, "pairing create request");
    return this.transport.json({
      method: "POST",
      path: "/v1/pairings",
      body,
      auth: true,
      response: PairingStatusSchema,
    });
  }

  /** `POST /v1/pairings/{pairingId}/join` — the pending device submits `mac1`. */
  joinPairing(pairingId: string, join: PairingJoinRequest): Promise<PairingStatus> {
    const id = checked(PairingIdSchema, pairingId, "pairingId");
    const body = checked(PairingJoinRequestSchema, join, "pairing join");
    return this.transport.json({
      method: "POST",
      path: `/v1/pairings/${encodeURIComponent(id)}/join`,
      body,
      auth: true,
      response: PairingStatusSchema,
    });
  }

  /** `POST /v1/pairings/{pairingId}/accept` — the creator submits `mac2`. */
  acceptPairing(pairingId: string, accept: PairingAcceptRequest): Promise<PairingStatus> {
    const id = checked(PairingIdSchema, pairingId, "pairingId");
    const body = checked(PairingAcceptRequestSchema, accept, "pairing accept");
    return this.transport.json({
      method: "POST",
      path: `/v1/pairings/${encodeURIComponent(id)}/accept`,
      body,
      auth: true,
      response: PairingStatusSchema,
    });
  }

  /** `GET /v1/pairings/{pairingId}` — both ends poll; a third device sees 404. */
  pairingStatus(pairingId: string): Promise<PairingStatus> {
    const id = checked(PairingIdSchema, pairingId, "pairingId");
    return this.transport.json({
      method: "GET",
      path: `/v1/pairings/${encodeURIComponent(id)}`,
      auth: true,
      response: PairingStatusSchema,
    });
  }

  /** `DELETE /v1/pairings/{pairingId}` — the creator cancels. */
  closePairing(pairingId: string): Promise<PairingStatus> {
    const id = checked(PairingIdSchema, pairingId, "pairingId");
    return this.transport.json({
      method: "DELETE",
      path: `/v1/pairings/${encodeURIComponent(id)}`,
      auth: true,
      response: PairingStatusSchema,
    });
  }

  /*
   * Vault keys and whole-vault delete (detailed design §2.9; relay-server
   * `apps/relay-server/src/vault/routes.ts`). The relay stores ciphertext only:
   * `PUT` checks the wrapper is the caller and enforces the signature, `GET` is
   * open to every trusted vault-access device, and `DELETE` refuses the vault
   * the chain currently points at with `VAULT_ROTATION_PENDING`.
   */

  /** `PUT /v1/vaults/{vaultId}/keys/{recipient}` — upload one signed wrap object. */
  async putVaultWrap(vaultId: string, recipient: string, wrap: WrapObject): Promise<void> {
    const id = checked(VaultIdSchema, vaultId, "vaultId");
    const to = checked(WrapRecipientSchema, recipient, "vault recipient");
    const body = checked(WrapObjectSchema, wrap, "wrap object");
    await this.transport.void({
      method: "PUT",
      path: `/v1/vaults/${encodeURIComponent(id)}/keys/${encodeURIComponent(to)}`,
      body,
      auth: true,
    });
  }

  /** `GET /v1/vaults/{vaultId}/keys/{recipient}` — the wrap addressed to `recipient`; `null` on 404. */
  async getVaultWrap(vaultId: string, recipient: string): Promise<WrapObject | null> {
    const id = checked(VaultIdSchema, vaultId, "vaultId");
    const to = checked(WrapRecipientSchema, recipient, "vault recipient");
    try {
      return await this.transport.json({
        method: "GET",
        path: `/v1/vaults/${encodeURIComponent(id)}/keys/${encodeURIComponent(to)}`,
        auth: true,
        response: WrapObjectSchema,
      });
    } catch (error) {
      // 404 means the wrap has not been uploaded for that recipient yet.
      if (isRelayError(error) && error.code === "RELAY_NOT_FOUND" && error.httpStatus === 404) return null;
      throw error;
    }
  }

  /** `DELETE /v1/vaults/{vaultId}` — drop a superseded vault's objects and wraps (§6.10). */
  async deleteVault(vaultId: string): Promise<void> {
    const id = checked(VaultIdSchema, vaultId, "vaultId");
    await this.transport.void({ method: "DELETE", path: `/v1/vaults/${encodeURIComponent(id)}`, auth: true });
  }

  /*
   * Directed pairing and strict password reset (account and devices design
   * 2026-12-15 §§4-6). Every call below is on its own path, so a relay without
   * them answers `404` and nothing older changes shape.
   */

  /** `GET /v1/account/capabilities` — what this relay implements; unauthenticated. */
  accountCapabilities(): Promise<AccountCapabilities> {
    return this.transport.json({
      method: "GET",
      path: "/v1/account/capabilities",
      response: AccountCapabilitiesSchema,
    });
  }

  /** `POST /v1/directed-pairings` — start, or return the live request for the same pair. */
  createDirectedPairing(request: DirectedPairingCreateRequest): Promise<DirectedResult> {
    const body = checked(DirectedPairingCreateRequestSchema, request, "directed pairing request");
    return this.transport.json({
      method: "POST",
      path: "/v1/directed-pairings",
      body,
      auth: true,
      response: DirectedResultSchema,
    });
  }

  /** `GET /v1/directed-pairings` — this device's own inbox; it never carries a code. */
  listDirectedPairings(): Promise<DirectedRequestList> {
    return this.transport.json({ method: "GET", path: "/v1/directed-pairings", auth: true, response: DirectedRequestListSchema });
  }

  /** `POST /v1/directed-pairings/{id}/respond` — accept, decline or cancel. */
  respondDirectedPairing(id: string, request: DirectedPairingRespondRequest): Promise<DirectedResult> {
    const requestId = checked(DirectedRequestIdSchema, id, "directed request id");
    const body = checked(DirectedPairingRespondRequestSchema, request, "directed pairing response");
    return this.transport.json({
      method: "POST",
      path: `/v1/directed-pairings/${encodeURIComponent(requestId)}/respond`,
      body,
      auth: true,
      response: DirectedResultSchema,
    });
  }

  /** `POST /v1/directed-pairings/{id}/authorize` — the Host consumes the controller's code once. */
  authorizeDirectedPairing(id: string, request: DirectedPairingAuthorizeRequest): Promise<DirectedPairingAuthorizeResponse> {
    const requestId = checked(DirectedRequestIdSchema, id, "directed request id");
    const body = checked(DirectedPairingAuthorizeRequestSchema, request, "directed pairing authorization");
    return this.transport.json({
      method: "POST",
      path: `/v1/directed-pairings/${encodeURIComponent(requestId)}/authorize`,
      body,
      auth: true,
      response: DirectedPairingAuthorizeResponseSchema,
    });
  }

  /** `POST /v1/directed-pairings/{id}/result` — what the Host's own confirmation did. */
  reportDirectedPairing(id: string, request: DirectedPairingResultRequest): Promise<DirectedResult> {
    const requestId = checked(DirectedRequestIdSchema, id, "directed request id");
    const body = checked(DirectedPairingResultRequestSchema, request, "directed pairing result");
    return this.transport.json({
      method: "POST",
      path: `/v1/directed-pairings/${encodeURIComponent(requestId)}/result`,
      body,
      auth: true,
      response: DirectedResultSchema,
    });
  }

  /** `POST /v1/auth/password/reset` — a reset code and a device proof; it never signs in. */
  async resetPassword(request: PasswordResetRequest): Promise<void> {
    const body = checked(PasswordResetRequestSchema, request, "password reset request");
    await this.transport.void({ method: "POST", path: "/v1/auth/password/reset", body });
  }
}
