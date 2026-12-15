/*
 * The pairing controller (detailed design §3.8): one mailbox, seen from the
 * side that created it and from the side that is joining.
 *
 * The relay never sees the pairing code, so everything that proves identity
 * happens here: the creator verifies `mac1` before it asks the user to confirm a
 * fingerprint, and the joiner verifies `mac2` before it accepts a chain. A
 * failure is not "retry the request" — a wrong `mac1` burns the mailbox (§3.8),
 * because the only party who can produce one without the code is an attacker.
 *
 * The derived MAC key lives in this object for the mailbox's lifetime and is
 * never part of a snapshot; `dispose()` zeroes it.
 */
import type { DeviceDescriptor, PairingAccept, PairingStatus } from "@pi-harbor/shared/relay";
import type { CryptoProvider } from "../protocol/crypto.js";
import { fingerprintOf } from "../protocol/ids.js";
import {
  computeAcceptMac,
  computeJoinMac,
  decodePairingCode,
  derivePairingKeys,
  encodePairingCode,
  PAIRING_SECRET_BYTES,
  verifyAcceptMac,
  verifyJoinMac,
} from "../protocol/pairing-codes.js";
import { invalidRequest, RelayError } from "./errors.js";

/**
 * What the UI shows (detailed design §3.8). `created`/`joined`/`confirming` are
 * the creator's track, `waitingAccept` the joiner's; both end in `accepted`,
 * `cancelled` or `expired`.
 */
export const PAIRING_UI_STATES = [
  "created",
  "joined",
  "confirming",
  "waitingAccept",
  "accepted",
  "cancelled",
  "expired",
] as const;
export type PairingUiState = (typeof PAIRING_UI_STATES)[number];

/** The calls this controller makes; a subset of `RelayAccountClient` (§3.6). */
export interface PairingTransport {
  createPairing(request: { pairingId: string }): Promise<PairingStatus>;
  joinPairing(pairingId: string, join: { descriptor: DeviceDescriptor; mac1: string }): Promise<PairingStatus>;
  acceptPairing(
    pairingId: string,
    accept: { genesisHash: string; headHash: string; mac2: string },
  ): Promise<PairingStatus>;
  pairingStatus(pairingId: string): Promise<PairingStatus>;
  closePairing(pairingId: string): Promise<PairingStatus>;
}

export interface PairingSnapshot {
  readonly role: "creator" | "joiner";
  readonly pairingId: string;
  readonly state: PairingUiState;
  readonly expiresAt: string;
  /**
   * The creator's pending confirmation (P-06): who is joining and the
   * fingerprint the user compares on the new device. The joiner's own entry
   * carries its descriptor too, so a UI can show "this device".
   */
  readonly join?: { readonly descriptor: DeviceDescriptor; readonly fingerprint: string };
}

export interface PairingControllerOptions {
  readonly client: PairingTransport;
  readonly crypto: CryptoProvider;
  readonly now: () => number;
  /** The account the mailbox belongs to; both MACs bind it. */
  readonly accountId: () => string | null;
  /** This device's own id, needed to bind `mac2`. */
  readonly selfDeviceId: () => string | null;
  /** This device's descriptor, which the joiner always signs. */
  readonly selfDescriptor: () => DeviceDescriptor;
  /**
   * Creator: append the `device.add` entry and report the new head. The ledger
   * owns signing and conflict retries; this controller only needs the result.
   */
  readonly admitDevice: (input: {
    readonly descriptor: DeviceDescriptor;
    readonly pairingId: string;
    readonly vaultAccess: boolean;
  }) => Promise<{ readonly genesisHash: string; readonly headHash: string }>;
  /** Joiner: re-load the chain and answer whether it holds this device at this head. */
  readonly confirmChain: (input: {
    readonly genesisHash: string;
    readonly headHash: string;
    readonly deviceId: string;
  }) => Promise<boolean>;
  readonly onChange: () => void;
}

interface Session {
  readonly role: "creator" | "joiner";
  readonly account: string;
  readonly pairingId: string;
  readonly expiresAt: string;
  /** K from §3.8; memory only, zeroed by `dispose()`. */
  macKey: Uint8Array;
  state: PairingUiState;
  /** The creator shows this once; it never reaches a snapshot. */
  code?: string;
  join?: { descriptor: DeviceDescriptor; fingerprint: string };
  accept?: PairingAccept;
}

/**
 * One pairing mailbox at a time. The design allows two per account, but the UI
 * opens one per dialog (§7.4), and a second concurrent mailbox would give a user
 * two codes that look alike.
 */
export class PairingController {
  private readonly options: PairingControllerOptions;
  private session: Session | null = null;

  constructor(options: PairingControllerOptions) {
    this.options = options;
  }

  /** P-05: mint the code and open the mailbox. */
  async create(): Promise<{ pairingId: string; code: string; expiresAt: string }> {
    if (this.session !== null) throw this.busy();
    const account = this.requireAccount();
    const secret = this.newSecret();
    const keys = derivePairingKeys(secret, this.options.crypto);
    const status = await this.options.client.createPairing({ pairingId: keys.pairingId });
    const code = encodePairingCode(secret);
    this.session = {
      role: "creator",
      account,
      pairingId: keys.pairingId,
      expiresAt: status.expiresAt,
      macKey: keys.macKey,
      state: "created",
      code,
    };
    this.emit();
    return { pairingId: keys.pairingId, code, expiresAt: status.expiresAt };
  }

  /** P-04: type the code, derive the same mailbox, and submit `mac1`. */
  async join(code: string): Promise<void> {
    if (this.session !== null) throw this.busy();
    const account = this.requireAccount();
    const secret = decodePairingCode(code);
    // A code that does not decode is indistinguishable from an expired mailbox
    // to the user (§3.8): both mean "ask the other device for a new code".
    if (secret === null) throw this.expired();
    const keys = derivePairingKeys(secret, this.options.crypto);
    const descriptor = this.options.selfDescriptor();
    const mac1 = computeJoinMac(
      keys.macKey,
      { purpose: "join", account, pairingId: keys.pairingId, descriptor },
      this.options.crypto,
    );
    const status = await this.options.client.joinPairing(keys.pairingId, { descriptor, mac1 });
    this.session = {
      role: "joiner",
      account,
      pairingId: keys.pairingId,
      expiresAt: status.expiresAt,
      macKey: keys.macKey,
      state: "waitingAccept",
      join: { descriptor, fingerprint: fingerprintOf(descriptor.deviceId) },
    };
    this.emit();
  }

  /**
   * Pull the mailbox forward. Both ends call this after a `pairing.event` and
   * while a dialog is open, so a lost frame costs one poll rather than the
   * pairing. Returns the snapshot after the move.
   */
  async sync(): Promise<PairingSnapshot | null> {
    const session = this.session;
    if (session === null) return null;
    if (this.expireIfPast(session)) return this.snapshot();
    if (session.state === "accepted" || session.state === "cancelled" || session.state === "expired") {
      return this.snapshot();
    }
    const status = await this.options.client.pairingStatus(session.pairingId);
    switch (status.state) {
      case "joined":
        this.acceptJoin(session, status);
        break;
      case "accepted":
        await this.confirmAccept(session, status);
        break;
      case "closed":
        session.state = "cancelled";
        break;
      case "expired":
        session.state = "expired";
        break;
      case "created":
        // Still waiting for the other device; nothing to change.
        break;
    }
    this.emit();
    return this.snapshot();
  }

  /** P-06: confirm the fingerprint and admit the device (§3.8, step 5-6). */
  async accept(input: { grantVault: boolean }): Promise<void> {
    const session = this.session;
    if (session === null || session.role !== "creator") throw this.expired();
    if (session.state !== "confirming" || session.join === undefined) throw this.expired();
    if (input.grantVault && session.join.descriptor.wrapPub === null) {
      throw invalidRequest("vault access requires a wrapping public key");
    }
    const { genesisHash, headHash } = await this.options.admitDevice({
      descriptor: session.join.descriptor,
      pairingId: session.pairingId,
      vaultAccess: input.grantVault,
    });
    const mac2 = computeAcceptMac(
      session.macKey,
      {
        purpose: "accept",
        account: session.account,
        pairingId: session.pairingId,
        newDeviceId: session.join.descriptor.deviceId,
        genesisHash,
        headHash,
      },
      this.options.crypto,
    );
    // The mailbox's own expiry no longer matters: the accept is the last
    // message, and the relay's answer is only "recorded".
    await this.options.client.acceptPairing(session.pairingId, { genesisHash, headHash, mac2 });
    session.state = "accepted";
    session.accept = { genesisHash, headHash, mac2 };
    this.emit();
  }

  /**
   * The creator gives up, or reports a fingerprint it did not recognise. The
   * mailbox always closes; only the error the caller sees differs, because a
   * mismatch is a security event the UI has to name (§7.7).
   */
  async cancel(input: { reason: "user" | "fingerprint_mismatch" }): Promise<void> {
    const session = this.session;
    if (session === null) return;
    await this.options.client.closePairing(session.pairingId);
    session.state = "cancelled";
    this.emit();
    if (input.reason === "fingerprint_mismatch") {
      throw new RelayError({
        code: "PAIRING_FINGERPRINT_MISMATCH",
        message: "the fingerprint did not match, so the mailbox was closed",
      });
    }
  }

  /** A `pairing.event` frame from the device link (§2.8). */
  async handleEvent(frame: { pairingId: string; event: "joined" | "accepted" | "closed" }): Promise<void> {
    const session = this.session;
    if (session === null || session.pairingId !== frame.pairingId) return;
    if (frame.event === "closed") {
      session.state = "cancelled";
      this.emit();
      return;
    }
    await this.sync();
  }

  getSnapshot(): PairingSnapshot | null {
    const session = this.session;
    if (session !== null && this.expireIfPast(session)) this.emit();
    return this.snapshot();
  }

  /** Drop the mailbox and its key; called when the account stops. */
  dispose(): void {
    const session = this.session;
    this.session = null;
    if (session !== null) session.macKey.fill(0);
  }

  private acceptJoin(session: Session, status: PairingStatus): void {
    if (session.role !== "creator") return;
    const join = status.join;
    if (join === undefined) throw this.protocolError("the mailbox reports `joined` without a join");
    const verified = verifyJoinMac(
      session.macKey,
      { purpose: "join", account: session.account, pairingId: session.pairingId, descriptor: join.descriptor },
      join.mac1,
      this.options.crypto,
    );
    if (!verified) {
      // Someone knew the `pairingId` but not the code. Burn the mailbox and say so.
      session.state = "cancelled";
      void this.options.client.closePairing(session.pairingId).catch(() => undefined);
      throw new RelayError({
        code: "PAIRING_MAC_INVALID",
        message: "the joining device did not prove the pairing code",
      });
    }
    session.state = "confirming";
    session.join = { descriptor: join.descriptor, fingerprint: fingerprintOf(join.descriptor.deviceId) };
  }

  private async confirmAccept(session: Session, status: PairingStatus): Promise<void> {
    if (session.role !== "joiner") {
      // The creator learns it from its own `accept()`; a poll that finds the
      // mailbox accepted is the same fact, one request later.
      session.state = "accepted";
      if (status.accept !== undefined) session.accept = status.accept;
      return;
    }
    const accept = status.accept;
    if (accept === undefined) throw this.protocolError("the mailbox reports `accepted` without an accept");
    const selfDeviceId = this.options.selfDeviceId();
    if (selfDeviceId === null) throw this.protocolError("the account has no device id while pairing");
    const verified = verifyAcceptMac(
      session.macKey,
      {
        purpose: "accept",
        account: session.account,
        pairingId: session.pairingId,
        newDeviceId: selfDeviceId,
        genesisHash: accept.genesisHash,
        headHash: accept.headHash,
      },
      accept.mac2,
      this.options.crypto,
    );
    if (!verified) {
      session.state = "cancelled";
      throw new RelayError({
        code: "PAIRING_MAC_INVALID",
        message: "the trusted device did not prove the pairing code",
      });
    }
    const confirmed = await this.options.confirmChain({
      genesisHash: accept.genesisHash,
      headHash: accept.headHash,
      deviceId: selfDeviceId,
    });
    if (!confirmed) {
      // The chain does not hold this device at that head: do not trust it, and
      // let the user start over (§3.8, joiner's `mac2` failure row).
      session.state = "cancelled";
      throw new RelayError({
        code: "LEDGER_INVALID",
        message: "the chain does not admit this device at the head the creator named",
      });
    }
    session.state = "accepted";
    session.accept = accept;
  }

  /** `true` when this call expired the mailbox. */
  private expireIfPast(session: Session): boolean {
    if (session.state === "accepted" || session.state === "cancelled" || session.state === "expired") return false;
    if (Date.parse(session.expiresAt) > this.options.now()) return false;
    session.state = "expired";
    return true;
  }

  private snapshot(): PairingSnapshot | null {
    const session = this.session;
    if (session === null) return null;
    return {
      role: session.role,
      pairingId: session.pairingId,
      state: session.state,
      expiresAt: session.expiresAt,
      ...(session.join === undefined ? {} : { join: session.join }),
    };
  }

  /** S is 100 random bits in 13 bytes with the high nibble clear (§3.8). */
  private newSecret(): Uint8Array {
    const secret = this.options.crypto.randomBytes(PAIRING_SECRET_BYTES);
    secret[0] = (secret[0] ?? 0) & 0x0f;
    return secret;
  }

  private requireAccount(): string {
    const account = this.options.accountId();
    if (account === null) throw this.expired();
    return account;
  }

  private emit(): void {
    this.options.onChange();
  }

  private busy(): RelayError {
    return new RelayError({
      code: "RELAY_CLIENT_UNSUPPORTED",
      message: "a pairing mailbox is already open on this device",
    });
  }

  private expired(): RelayError {
    return new RelayError({ code: "PAIRING_EXPIRED", message: "this pairing mailbox is not open" });
  }

  private protocolError(detail: string): RelayError {
    return new RelayError({ code: "RELAY_CLIENT_UNSUPPORTED", message: detail, marker: "invalid_response" });
  }
}
