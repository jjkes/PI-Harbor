import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { DeviceDescriptor, DirectedRequest, DirectedResult } from "@pi-harbor/shared/relay";
import type { AuthContext } from "../auth/tokens.js";
import { encodeBase64Url } from "../base64url.js";
import type { RelayDb } from "../db/relay-db.js";
import { isoTimestamp } from "../http/context.js";
import { badRequest, forbidden, rateLimited, RelayHttpError } from "../http/errors.js";
import type { TrustCache } from "../ledger/trust-state.js";

/*
 * The directed pairing inbox (account and devices design 2026-12-15 §§5-6).
 *
 * A request is a short-lived rendezvous record for exactly one directed pair.
 * It is not a permission: the Host still has to redeem the controller's code,
 * revalidate everything locally and save its own grant. The relay derives the
 * account, the caller and both identities from its own rows and the session —
 * never from a request body — binds the pair to the chain's genesis, and keeps
 * the digits out of every list it serves.
 *
 * The records live in memory only: a relay restart expires pending requests
 * and touches no grant (design §6).
 */

const TTL_MS = 5 * 60_000;
/** How long an expired request stays readable, so a client can see why. */
const EXPIRED_RETENTION_MS = 60_000;

/**
 * How long the Host may still report its own outcome after it redeemed the
 * code. It is a window of its own: it never extends the code's five-minute
 * life, never reopens redemption and never invents an outcome.
 */
const REPORT_WINDOW_MS = 60_000;
const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
const MAX_LIVE_REQUESTS = 32;

type Role = "host" | "controller";
type Phase = DirectedRequest["phase"];
const TERMINAL: ReadonlySet<Phase> = new Set<Phase>(["granted", "declined", "canceled", "expired", "failed"]);

/** What the relay knows about one side of a pair, from its own rows. */
interface Bound {
  readonly deviceId: string;
  readonly signPub: string;
  readonly noisePub: string;
  readonly wrapPub: string | null;
  readonly hostId: string | null;
  readonly label: string;
  readonly platform: string;
  readonly createdAt: string;
}

interface Entry {
  readonly id: string;
  readonly accountId: string;
  readonly genesisHash: string;
  readonly host: Bound;
  readonly controller: Bound;
  /** The session that produced the code; it has to be live at redemption. */
  controllerSessionId: string;
  readonly initiator: Role;
  phase: Phase;
  /** Fixed at creation, whatever the peer does later (design §5). */
  readonly expiresAt: number;
  code: string | null;

  /**
   * Set when the Host redeems the code. From then on the only remaining step
   * is the Host's completion report, and it has this deadline of its own.
   */
  reportUntil: number | null;
}

interface AccountBox {
  requests: Entry[];
  creates: number[];
  responds: number[];
  redeems: number[];
}

function unavailable(status = 404): RelayHttpError {
  return new RelayHttpError({ status, code: "PAIRING_EXPIRED", message: "this pairing request is not available" });
}

function conflict(message: string): RelayHttpError {
  return new RelayHttpError({ status: 409, code: "RELAY_PRECONDITION_FAILED", message });
}

function descriptorOf(bound: Bound): DeviceDescriptor {
  return {
    deviceId: bound.deviceId,
    label: bound.label,
    platform: bound.platform,
    signPub: bound.signPub,
    noisePub: bound.noisePub,
    wrapPub: bound.wrapPub,
    hostId: bound.hostId,
    createdAt: bound.createdAt,
  };
}

/** Identity only: a rename is not a different device. */
function sameIdentity(a: Bound, b: Bound): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.signPub === b.signPub &&
    a.noisePub === b.noisePub &&
    a.wrapPub === b.wrapPub &&
    a.hostId === b.hostId
  );
}

export function createDirectedPairingMailbox(db: RelayDb, trust: TrustCache, now: () => number) {
  const secret = randomBytes(32);
  const accounts = new Map<string, AccountBox>();
  const DEVICE_SQL = `SELECT device_id, sign_pub, noise_pub, wrap_pub, label, platform, relay_state, signed_out, created_at
       FROM devices WHERE account_id = $1 AND device_id = $2`;
  const LIVE_SESSION_SQL = `SELECT d.device_id
       FROM auth_sessions s
       JOIN devices d ON d.account_id = s.account_id AND d.device_id = s.device_id
       JOIN accounts a ON a.id = s.account_id
      WHERE s.id = $1 AND s.account_id = $2 AND s.device_id = $3
        AND s.revoked_at IS NULL AND s.expires_at > $4 AND a.status = 'active'
        AND d.relay_state IN ('pending', 'active') AND d.signed_out = 0`;

  async function sessionLive(sessionId: string, accountId: string, deviceId: string, at: number): Promise<boolean> {
    if (sessionId.length === 0) return false;
    const row = (await db.query(LIVE_SESSION_SQL, [sessionId, accountId, deviceId, at])).rows[0];
    return row !== undefined;
  }

  /**
   * The device as the relay itself sees it. A row the chain no longer agrees
   * with — a changed key, a removed or blocked device, a signed-out row — is
   * not a device that may take part in a request.
   */
  async function bind(accountId: string, deviceId: string): Promise<Bound | null> {
    const row = (await db.query(DEVICE_SQL, [accountId, deviceId])).rows[0];
    if (row === undefined) return null;
    const state = String(row.relay_state);
    if (state !== "pending" && state !== "active") return null;
    if (Number(row.signed_out) !== 0) return null;
    const signPub = String(row.sign_pub);
    const noisePub = String(row.noise_pub);
    const wrapPub = row.wrap_pub === "" ? null : String(row.wrap_pub);
    const ledger = (await trust.state(accountId))?.devices.get(deviceId)?.descriptor;
    if (ledger !== undefined) {
      if (ledger.signPub !== signPub || ledger.noisePub !== noisePub || ledger.wrapPub !== wrapPub) return null;
      return {
        deviceId,
        signPub,
        noisePub,
        wrapPub,
        hostId: ledger.hostId,
        label: ledger.label,
        platform: ledger.platform,
        createdAt: ledger.createdAt,
      };
    }
    return {
      deviceId,
      signPub,
      noisePub,
      wrapPub,
      hostId: null,
      label: String(row.label),
      platform: String(row.platform),
      createdAt: isoTimestamp(Number(row.created_at)),
    };
  }

  function digest(id: string, code: string): Buffer {
    return createHmac("sha256", secret).update(id).update("\0").update(code).digest();
  }

  function codeMatches(entry: Entry, code: string): boolean {
    const expected = entry.code;
    return expected !== null && timingSafeEqual(digest(entry.id, expected), digest(entry.id, code));
  }

  /** Rejection sampling: every digit has exactly 25 possible byte values. */
  function mintCode(): string {
    let code = "";
    while (code.length < 6) {
      for (const byte of randomBytes(6 - code.length)) {
        if (byte < 250) code += String(byte % 10);
      }
    }
    return code;
  }

  /** The moment after which nothing can be done with this record any more. */
  function deadlineOf(entry: Entry): number {
    return entry.reportUntil !== null ? Math.max(entry.expiresAt, entry.reportUntil) : entry.expiresAt;
  }

  function prune(box: AccountBox, at: number): void {
    box.requests = box.requests.filter((entry) => deadlineOf(entry) + EXPIRED_RETENTION_MS > at);
    for (const action of ["creates", "responds", "redeems"] as const) {
      box[action] = box[action].filter((time) => time > at - WINDOW_MS);
    }
  }

  function attempt(accountId: string, action: "creates" | "responds" | "redeems", at: number): AccountBox {
    const box: AccountBox = accounts.get(accountId) ?? { requests: [], creates: [], responds: [], redeems: [] };
    prune(box, at);
    const times = box[action];
    if (times.length >= MAX_ATTEMPTS) {
      throw rateLimited("RELAY_RATE_LIMITED", "too many pairing request attempts", (times[0] ?? at) + WINDOW_MS - at);
    }
    times.push(at);
    accounts.set(accountId, box);
    return box;
  }

  function find(box: AccountBox | undefined, id: string): Entry | null {
    return box?.requests.find((entry) => entry.id === id) ?? null;
  }

  function expired(entry: Entry, at: number): boolean {
    // A redeemed request has no code left to protect. Only the Host's report
    // remains, and it runs on its own window; when that closes the record
    // expires — never "granted", never "canceled", because the relay never
    // heard an outcome and touches no grant either way.
    if (entry.phase === "confirming") {
      if ((entry.reportUntil ?? 0) > at) return false;
      entry.phase = "expired";
      return true;
    }
    if (entry.expiresAt > at) return false;
    if (!TERMINAL.has(entry.phase)) {
      entry.phase = "expired";
      entry.code = null;
    }
    return true;
  }

  function view(entry: Entry): DirectedRequest {
    // While the request is confirming, the deadline it reports is the report
    // deadline: the code is already spent, so this value can never be read as
    // a code lifetime.
    const deadline =
      entry.phase === "confirming" && entry.reportUntil !== null ? entry.reportUntil : entry.expiresAt;
    return {
      id: entry.id,
      hostDeviceId: entry.host.deviceId,
      controllerDeviceId: entry.controller.deviceId,
      initiator: entry.initiator,
      phase: entry.phase,
      expiresAt: isoTimestamp(deadline),
    };
  }

  /** The digits belong to the controller of this request and to nobody else. */
  function resultFor(entry: Entry, caller: AuthContext): DirectedResult {
    const code = entry.code;
    return code !== null && caller.deviceId === entry.controller.deviceId
      ? { request: view(entry), code }
      : { request: view(entry) };
  }

  function otherLiveCode(box: AccountBox, entry: Entry, at: number): boolean {
    return box.requests.some(
      (other) =>
        other.id !== entry.id &&
        other.controller.deviceId === entry.controller.deviceId &&
        other.code !== null &&
        !expired(other, at) &&
        !TERMINAL.has(other.phase),
    );
  }

  return {
    async create(auth: AuthContext, input: { peerDeviceId: string; role: Role }): Promise<DirectedResult> {
      const at = now();
      const { accountId, deviceId, sessionId } = auth;
      if (input.peerDeviceId === deviceId) throw badRequest("a device cannot pair with itself");
      const caller = await bind(accountId, deviceId);
      if (caller === null || !(await sessionLive(sessionId, accountId, deviceId, at))) {
        throw forbidden("RELAY_FORBIDDEN", "this device cannot start a pairing request");
      }
      const state = await trust.state(accountId);
      if (state === null) throw conflict("this account has no trust chain yet");
      // One answer for a peer in another account, a removed one and an unknown one.
      const peer = await bind(accountId, input.peerDeviceId);
      if (peer === null) throw forbidden("RELAY_FORBIDDEN", "the other device is not eligible");
      const host = input.role === "host" ? caller : peer;
      const controller = input.role === "host" ? peer : caller;
      if (!state.devices.has(host.deviceId) || host.hostId === null || host.wrapPub === null) {
        throw forbidden("RELAY_FORBIDDEN", "only a trusted computer with a Host ID can be the Host of a pairing request");
      }
      const box = attempt(accountId, "creates", at);
      const live = box.requests.filter((entry) => !expired(entry, at) && !TERMINAL.has(entry.phase));
      if (live.length >= MAX_LIVE_REQUESTS) {
        throw rateLimited("RELAY_RATE_LIMITED", "too many pairing requests", WINDOW_MS);
      }
      const same = live.find(
        (entry) => entry.host.deviceId === host.deviceId && entry.controller.deviceId === controller.deviceId,
      );
      if (same !== undefined) {
        // A second start for the same pair is the same request, never a new code.
        if (sameIdentity(same.host, host) && sameIdentity(same.controller, controller)) return resultFor(same, auth);
        // One of the two identities changed: the old request can never be redeemed.
        same.phase = "failed";
        same.code = null;
      }
      if (input.role === "controller" && live.some((entry) => entry.controller.deviceId === controller.deviceId && entry.code !== null)) {
        throw conflict("cancel the previous pairing request first");
      }
      const entry: Entry = {
        id: encodeBase64Url(randomBytes(16)),
        accountId,
        genesisHash: state.genesisHash,
        host,
        controller,
        controllerSessionId: input.role === "controller" ? sessionId : "",
        initiator: input.role,
        // A controller that asks first gets its code at once; a Host has to wait
        // for the peer to accept before any code exists.
        phase: input.role === "controller" ? "ready" : "waiting",
        expiresAt: at + TTL_MS,
        code: input.role === "controller" ? mintCode() : null,
        reportUntil: null,
      };
      box.requests.push(entry);
      return resultFor(entry, auth);
    },

    list(auth: AuthContext): DirectedRequest[] {
      const at = now();
      const box = accounts.get(auth.accountId);
      if (box === undefined) return [];
      const rows: DirectedRequest[] = [];
      for (const entry of box.requests) {
        expired(entry, at);
        // Only the two sides of a request may read it.
        if (entry.host.deviceId !== auth.deviceId && entry.controller.deviceId !== auth.deviceId) continue;
        rows.push(view(entry));
      }
      return rows;
    },

    async respond(auth: AuthContext, id: string, action: "accept" | "decline" | "cancel"): Promise<DirectedResult> {
      const at = now();
      const { accountId, deviceId, sessionId } = auth;
      const box = attempt(accountId, "responds", at);
      const entry = find(box, id);
      if (entry === null || expired(entry, at) || TERMINAL.has(entry.phase)) throw unavailable();
      const role: Role | null =
        deviceId === entry.host.deviceId ? "host" : deviceId === entry.controller.deviceId ? "controller" : null;
      if (role === null) throw unavailable();
      const caller = await bind(accountId, deviceId);
      if (
        caller === null ||
        !sameIdentity(caller, role === "host" ? entry.host : entry.controller) ||
        !(await sessionLive(sessionId, accountId, deviceId, at)) ||
        (await trust.state(accountId))?.genesisHash !== entry.genesisHash
      ) {
        throw unavailable();
      }
      // Only a request that still waits for an answer or still holds a live
      // code may be answered. A redeemed request is closed to both sides: the
      // Host has already written its own grant, so a later cancel or decline
      // could only misreport it. Re-checked after the awaits: a concurrent
      // answer may have moved the request while this one was reading the rows.
      if (expired(entry, at) || TERMINAL.has(entry.phase)) throw unavailable();
      if (entry.phase !== "waiting" && entry.phase !== "ready") throw unavailable();
      const isInitiator = entry.initiator === role;
      if (action === "accept") {
        // Only the invited controller answers a Host's invitation, and only
        // while it waits.
        if (role !== "controller" || entry.initiator !== "host" || entry.phase !== "waiting") throw unavailable();
        if (otherLiveCode(box, entry, at)) throw conflict("cancel the previous pairing request first");
        entry.code = mintCode();
        entry.controllerSessionId = sessionId;
        entry.phase = "ready";
      } else if (action === "decline") {
        // The invited side refuses; the side that started it cannot.
        if (isInitiator) throw unavailable();
        entry.code = null;
        entry.phase = "declined";
      } else {
        if (!isInitiator) throw unavailable();
        entry.code = null;
        entry.phase = "canceled";
      }
      return resultFor(entry, auth);
    },

    /**
     * The Host consumes the code. Expiry, both identities, both sessions, the
     * genesis and the one-time code are checked here, and the code is gone
     * before the answer is written: a second redemption cannot win.
     */
    async authorize(auth: AuthContext, id: string, code: string): Promise<{ device: DeviceDescriptor }> {
      const at = now();
      const { accountId, deviceId, sessionId } = auth;
      const box = attempt(accountId, "redeems", at);
      const entry = find(box, id);
      if (
        entry === null ||
        entry.host.deviceId !== deviceId ||
        expired(entry, at) ||
        entry.phase !== "ready" ||
        entry.code === null
      ) {
        throw unavailable();
      }
      if ((await trust.state(accountId))?.genesisHash !== entry.genesisHash) throw unavailable();
      const host = await bind(accountId, deviceId);
      const controller = await bind(accountId, entry.controller.deviceId);
      if (host === null || !sameIdentity(host, entry.host) || host.hostId === null || host.wrapPub === null) {
        throw unavailable();
      }
      if (controller === null || !sameIdentity(controller, entry.controller)) throw unavailable();
      if (
        !(await sessionLive(sessionId, accountId, deviceId, at)) ||
        !(await sessionLive(entry.controllerSessionId, accountId, entry.controller.deviceId, at))
      ) {
        throw unavailable();
      }
      // Re-check and consume without any await in between: two concurrent
      // redemptions of the same code can have only one winner.
      if (expired(entry, at) || entry.phase !== "ready" || entry.code === null) throw unavailable();
      if (!codeMatches(entry, code)) throw unavailable();
      entry.code = null;
      entry.phase = "confirming";
      // The code is gone; only the Host's own report is still expected, and
      // it has a short window that never reopens redemption.
      entry.reportUntil = at + REPORT_WINDOW_MS;
      return { device: descriptorOf(controller) };
    },

    report(auth: AuthContext, id: string, outcome: "granted" | "failed"): DirectedResult {
      const at = now();
      const { accountId, deviceId } = auth;
      const entry = find(accounts.get(accountId), id);
      if (entry === null || entry.host.deviceId !== deviceId) throw unavailable();
      // Only the Host completes a redeemed request, and only inside the report
      // window. Outside it the record expires instead of claiming an outcome.
      if (entry.phase !== "confirming" || expired(entry, at)) throw unavailable();
      entry.phase = outcome === "granted" ? "granted" : "failed";
      return { request: view(entry) };
    },

    sweep(): void {
      const at = now();
      for (const [accountId, box] of accounts) {
        prune(box, at);
        if (!box.requests.length && !box.creates.length && !box.responds.length && !box.redeems.length) {
          accounts.delete(accountId);
        }
      }
    },
  };
}

export type DirectedPairingMailbox = ReturnType<typeof createDirectedPairingMailbox>;
