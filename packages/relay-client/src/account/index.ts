/*
 * `@pi-harbor/relay-client/account`: the account client (detailed design §3.6,
 * §3.7, §3.13). Platform-neutral: `fetch`, the crypto primitives, the signing
 * port and the store are injected, so no Node module is imported here.
 *
 * Node wiring (file store, Node crypto) lives in `~/node.ts`.
 */
export {
  type AccessTokenEvent,
  ACCESS_TOKEN_REFRESH_MARGIN_MS,
  TokenManager,
  type TokenManagerOptions,
} from "./tokens.js";
export {
  type AccountDocument,
  type AccountDocuments,
  type AccountStorePort,
  emptyAccountDocument,
  type MemoryAccountStore,
  memoryAccountStore,
  openTokens,
  type ProtectedBlob,
  type SecretProtector,
  SerialQueue,
  type StoredIdentity,
  type StoredTokens,
  sealTokens,
} from "./store.js";
export {
  type AppendResult,
  type AppendSigner,
  accountLedgerStorage,
  type EntryCosign,
  type EntryPlan,
  LEDGER_CONFLICT_RETRIES,
  LedgerClient,
  type LedgerClientOptions,
  type LedgerLocalState,
  type LedgerStorage,
  type RecoveryCosigner,
  recoveryCosigner,
  signLedgerEntry,
} from "./ledger.js";
export type { RelayHostAccept, RelayPeer, RelayTransportConnection } from "../e2e/transport.js";
export { RelayAccountClient } from "./client.js";
export {
  createDeviceIdentity,
  type DeviceIdentity,
  descriptorOf,
  fromStoredIdentity,
  loginDevice,
  loginProof,
  normalizeDeviceLabel,
  toStoredIdentity,
  withLabel,
} from "./identity.js";
export {
  AccountStateError,
  invalidRequest,
  invalidResponse,
  isRelayError,
  isRelayErrorCode,
  RELAY_CLIENT_ERROR_CODES,
  type RelayClientErrorCode,
  RelayError,
  type RelayErrorInit,
  type RelayErrorMarker,
  relayErrorDetail,
  retryAfterMsOf,
  toRelayError,
} from "./errors.js";

export {
  PAIRING_UI_STATES,
  PairingController,
  type PairingControllerOptions,
  type PairingSnapshot,
  type PairingTransport,
  type PairingUiState,
} from "./pairing.js";
export type { SigningPort } from "./ports.js";
export {
  type FetchLike,
  RELAY_REQUEST_TIMEOUT_MS,
  type RelayRequest,
  RelayTransport,
  type RelayTransportOptions,
  type RelayVoidRequest,
} from "./transport.js";
export {
  ACCOUNT_STATES,
  type AccountServiceOptions,
  type AccountSnapshot,
  type AccountState,
  type ChangePasswordInput,
  type CompleteGenesisInput,
  DefaultAccountService,
  type DisabledReason,
  type HostCandidate,
  type PairingService,
  type RecoveryService,
  type RecoveryWrapPort,
  type SignInInput,
  type Unsubscribe,
} from "./service.js";

export {
  type ConnectionPathPort,
  ConnectionPathSelector,
  type ConnectionPathSelectorOptions,
  type DirectChannel,
  P2P_ANSWER_TIMEOUT_MS,
  P2P_DIAL_DEADLINE_MS,
  P2P_FAILURE_REASONS,
  P2P_MAX_CANDIDATES,
  type P2pDialer,
  type P2pFailureReason,
} from "./path.js";
export {
  DEVICE_LINK_STATES,
  DeviceLink,
  type DeviceLinkOptions,
  type DeviceLinkState,
  type DevicePresence,
  LINK_BACKOFF_INITIAL_MS,
  LINK_BACKOFF_JITTER,
  LINK_BACKOFF_MAX_MS,
  LINK_BACKOFF_RESET_AFTER_MS,
  LINK_PATH,
  LINK_PING_INTERVAL_MS,
  LINK_SILENCE_LIMIT_MS,
  type LinkP2pFrame,
  type LinkRoute,
  type LinkRouteDirection,
  type LinkRouteEvent,
  type LinkRouteFrame,
  type LinkRoutePurpose,
  type LinkRouteState,
  type LinkTimerPort,
  linkUrl,
  type P2pAssistPort,
  systemTimers,
  type TimerHandle,
} from "./link.js";
export {
  checkVaultSet,
  type HostRpcCall,
  ROTATION_TRIGGER_KINDS,
  type ReconcileOutcome,
  type ReconcileRotationResult,
  type RotationResult,
  type RotationTrigger,
  type RotationTriggerInput,
  type RotationTriggerKind,
  rotationTriggers,
  type SealedWrap,
  vaultHostPortFromRpc,
  type VaultActor,
  type VaultChainPort,
  type VaultChainSnapshot,
  type VaultCreationResult,
  type VaultHostPort,
  type VaultJoinResult,
  type VaultJoinSkipReason,
  vaultRelayPort,
  type VaultRecoveryResult,
  type VaultRelayPort,
  VaultRotator,
  type VaultRotatorOptions,
} from "./vault-rotator.js";

/*
 * The directed pairing and strict reset contracts (account and devices design
 * 2026-12-15 §§4-6). They are defined once in `@pi-harbor/shared/relay` and
 * re-exported here, so a client of this entry point never has to reach into
 * the shared package for them.
 */
export type {
  AccountCapabilities,
  DirectedPairingAuthorizeRequest,
  DirectedPairingAuthorizeResponse,
  DirectedPairingCreateRequest,
  DirectedPairingPhase,
  DirectedPairingRespondRequest,
  DirectedPairingResultRequest,
  DirectedRequest,
  DirectedRequestId,
  DirectedRequestList,
  DirectedResult,
  PasswordResetRequest,
} from "@pi-harbor/shared/relay";
