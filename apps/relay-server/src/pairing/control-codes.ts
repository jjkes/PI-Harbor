import { createHmac, randomBytes } from "node:crypto";
import type { ControlCodeCreateRequest, DeviceDescriptor } from "@pi-harbor/shared/relay";
import type { AuthContext } from "../auth/tokens.js";
import type { RelayDb } from "../db/relay-db.js";
import { isoTimestamp } from "../http/context.js";
import { badRequest, rateLimited, RelayHttpError } from "../http/errors.js";
import type { TrustCache } from "../ledger/trust-state.js";

const TTL_MS = 5 * 60_000;
const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
const DESKTOP_PLATFORMS = new Set(["desktop", "darwin", "linux", "win32"]);

interface Entry {
  readonly sessionId: string;
  readonly device: DeviceDescriptor;
  readonly expiresAt: number;
}

interface AccountMailbox {
  readonly codes: Map<string, Entry>;
  creates: number[];
  redeems: number[];
}

function unavailable(status = 404): RelayHttpError {
  return new RelayHttpError({ status, code: "PAIRING_EXPIRED", message: "this control code is not available" });
}

function prune(box: AccountMailbox, at: number): void {
  for (const [key, entry] of box.codes) {
    if (entry.expiresAt <= at) box.codes.delete(key);
  }
  box.creates = box.creates.filter((time) => time > at - WINDOW_MS);
  box.redeems = box.redeems.filter((time) => time > at - WINDOW_MS);
}

/** A rendezvous only: the desktop still has to approve and sign any trust change. */
export function createControlCodeMailbox(db: RelayDb, trust: TrustCache, now: () => number) {
  const secret = randomBytes(32);
  const accounts = new Map<string, AccountMailbox>();
  const LIVE_SESSION_SQL = `SELECT d.sign_pub, d.noise_pub, d.wrap_pub, d.label, d.platform, d.relay_state
      FROM auth_sessions s
      JOIN devices d ON d.account_id = s.account_id AND d.device_id = s.device_id
      JOIN accounts a ON a.id = s.account_id
     WHERE s.id = $1 AND s.account_id = $2 AND s.device_id = $3
       AND s.revoked_at IS NULL AND s.expires_at > $4 AND a.status = 'active'
       AND d.relay_state IN ('pending', 'active') AND d.signed_out = 0`;

  function digest(accountId: string, code: string): string {
    return createHmac("sha256", secret).update(accountId).update("\0").update(code).digest("hex");
  }

  // Creation conflicts also reveal whether a code exists, so bound both operations.
  function attempt(accountId: string, action: "creates" | "redeems", at: number): AccountMailbox {
    const box: AccountMailbox = accounts.get(accountId) ?? { codes: new Map(), creates: [], redeems: [] };
    prune(box, at);
    const times = box[action];
    if (times.length >= MAX_ATTEMPTS) {
      throw rateLimited("RELAY_RATE_LIMITED", "too many control code attempts", (times[0] ?? at) + WINDOW_MS - at);
    }
    times.push(at);
    accounts.set(accountId, box);
    return box;
  }

  async function liveSession(accountId: string, sessionId: string, deviceId: string, at: number) {
    return (
      await db.query(LIVE_SESSION_SQL, [sessionId, accountId, deviceId, at])
    ).rows[0];
  }

  async function matches(
    accountId: string,
    sessionId: string,
    device: DeviceDescriptor,
    at: number,
  ): Promise<boolean> {
    const row = await liveSession(accountId, sessionId, device.deviceId, at);
    if (
      !row ||
      row.sign_pub !== device.signPub ||
      row.noise_pub !== device.noisePub ||
      row.wrap_pub !== (device.wrapPub ?? "") ||
      row.label !== device.label ||
      row.platform !== device.platform
    ) {
      return false;
    }
    if (row.relay_state === "pending") return device.wrapPub !== null || device.hostId === null;
    const trusted = (await trust.state(accountId))?.devices.get(device.deviceId)?.descriptor;
    // Identity is its keys and Host id, not the creation timestamp: the relay
    // row never stored the descriptor's own `createdAt`, so a device admitted
    // through pairing carries the relay's row time in the ledger and would
    // never match its own descriptor again.
    return (
      trusted !== undefined &&
      trusted.hostId === device.hostId &&
      trusted.signPub === device.signPub &&
      trusted.noisePub === device.noisePub &&
      trusted.wrapPub === device.wrapPub
    );
  }

  return {
    async create(auth: AuthContext, { code, device }: ControlCodeCreateRequest) {
      const at = now();
      const { accountId, deviceId, sessionId } = auth;
      if (device.deviceId !== deviceId || !(await matches(accountId, sessionId, device, at))) {
        throw badRequest("the descriptor does not match a signed-in device");
      }
      const { codes } = attempt(accountId, "creates", at);
      const key = digest(accountId, code);
      if (codes.has(key)) throw unavailable(409);
      for (const [previous, entry] of codes) {
        if (entry.device.deviceId === deviceId) codes.delete(previous);
      }
      const expiresAt = at + TTL_MS;
      codes.set(key, { sessionId, device, expiresAt });
      return { expiresAt: isoTimestamp(expiresAt) };
    },

    async redeem(auth: AuthContext, code: string) {
      const at = now();
      const { accountId, deviceId, sessionId } = auth;
      const desktop = (await trust.state(accountId))?.devices.get(deviceId)?.descriptor;
      const caller = await liveSession(accountId, sessionId, deviceId, at);
      if (
        !desktop ||
        !DESKTOP_PLATFORMS.has(desktop.platform) ||
        desktop.wrapPub === null ||
        caller?.relay_state !== "active"
      ) {
        throw unavailable();
      }
      const { codes } = attempt(accountId, "redeems", at);
      const key = digest(accountId, code);
      const entry = codes.get(key);
      if (!entry || entry.device.deviceId === deviceId) throw unavailable();
      // No await between lookup and deletion: concurrent redeems have exactly one winner.
      codes.delete(key);
      if (!(await matches(accountId, entry.sessionId, entry.device, at))) throw unavailable();
      return { device: entry.device };
    },

    sweep(): void {
      const at = now();
      for (const [id, box] of accounts) {
        prune(box, at);
        if (!box.codes.size && !box.creates.length && !box.redeems.length) accounts.delete(id);
      }
    },
  };
}

export type ControlCodeMailbox = ReturnType<typeof createControlCodeMailbox>;
