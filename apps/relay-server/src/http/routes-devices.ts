import { recordAudit } from "../audit/events.js";
import { DeviceSelfPatchSchema, type RelayDevice, type RelayDeviceState } from "@pi-harbor/shared/relay";
import { revokeDeviceSessions } from "../auth/tokens.js";
import type { Queryable } from "../db/relay-db.js";
import type { RelayHandler, RelayRequest, RelayResponse, RelayServices } from "./context.js";
import { isoTimestamp, requireDevice, wireRelayState } from "./context.js";
import { forbidden, notFound } from "./errors.js";
import type { RouteDefinition } from "./router.js";
import { validate } from "./validate.js";

/**
 * The device endpoints of detailed design §2.4. A device row is the relay's own
 * view of a device; its name and platform are mirrored from `device.update`
 * ledger entries, which stay the record of truth.
 */
export const DEVICE_ROUTES: readonly RouteDefinition<RelayHandler>[] = [
  { method: "GET", path: "/v1/devices", value: listDevices },
  { method: "PATCH", path: "/v1/devices/self", value: patchSelf },
  { method: "DELETE", path: "/v1/devices/{deviceId}", value: deleteDevice },
];

interface DeviceRecord {
  readonly deviceId: string;
  readonly label: string;
  readonly platform: string;
  readonly signPub: string;
  readonly noisePub: string;
  readonly wrapPub: string;
  readonly relayState: RelayDeviceState;
  readonly sharing: boolean;
  readonly createdAt: number;
  readonly lastSeenAt: number | null;
  readonly clientVersion: string | null;
}

const DEVICE_COLUMNS = `device_id, label, platform, sign_pub, noise_pub, wrap_pub, relay_state, sharing,
       created_at, last_seen_at, client_version`;

function toDeviceRecord(row: Record<string, unknown>): DeviceRecord {
  const state = String(row.relay_state);
  if (state !== "pending" && state !== "active" && state !== "blocked") {
    throw new Error(`the relay database holds an unknown device state: ${state}`);
  }
  return {
    deviceId: String(row.device_id),
    label: String(row.label),
    platform: String(row.platform),
    signPub: String(row.sign_pub),
    noisePub: String(row.noise_pub),
    wrapPub: String(row.wrap_pub),
    relayState: state,
    sharing: Number(row.sharing) !== 0,
    createdAt: Number(row.created_at),
    lastSeenAt: row.last_seen_at === null || row.last_seen_at === undefined ? null : Number(row.last_seen_at),
    clientVersion:
      row.client_version === null || row.client_version === undefined ? null : String(row.client_version),
  };
}

/**
 * The relay's view of a device (detailed design §2.4). `hostId` comes from the
 * device's trust-chain descriptor, which the relay's own row does not carry, so
 * it is `null` here; a client reads it from the ledger. A row stored the empty
 * string as "no wrap key", which leaves as `null`.
 */
function toRelayDevice(record: DeviceRecord): RelayDevice {
  return {
    deviceId: record.deviceId,
    label: record.label,
    platform: record.platform,
    signPub: record.signPub,
    noisePub: record.noisePub,
    wrapPub: record.wrapPub === "" ? null : record.wrapPub,
    hostId: null,
    relayState: wireRelayState(record.relayState),
    sharing: record.sharing,
    createdAt: isoTimestamp(record.createdAt),
    lastSeenAt: record.lastSeenAt === null ? null : isoTimestamp(record.lastSeenAt),
    clientVersion: record.clientVersion,
  };
}

async function selectDevice(db: Queryable, accountId: string, deviceId: string): Promise<DeviceRecord | null> {
  const row = (
    await db.query(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE account_id = $1 AND device_id = $2`, [
      accountId,
      deviceId,
    ])
  ).rows[0];
  return row === undefined ? null : toDeviceRecord(row);
}

/**
 * An `active` device sees the whole account; a `pending` one sees only itself,
 * so an unpaired install learns nothing about the other devices (detailed
 * design §2.4, summary §8.5).
 */
async function listDevices(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request);
  const rows =
    auth.relayState === "active"
      ? (
          await services.db.query(
            `SELECT ${DEVICE_COLUMNS} FROM devices WHERE account_id = $1 ORDER BY created_at, device_id`,
            [auth.accountId],
          )
        ).rows
      : (
          await services.db.query(
            `SELECT ${DEVICE_COLUMNS} FROM devices WHERE account_id = $1 AND device_id = $2`,
            [auth.accountId, auth.deviceId],
          )
        ).rows;
  return { status: 200, body: { devices: rows.map((row) => toRelayDevice(toDeviceRecord(row))) } };
}

async function patchSelf(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request);
  const body = validate(DeviceSelfPatchSchema, request.body, "the device update");
  await services.db.query(
    `UPDATE devices SET platform = COALESCE($1, platform), client_version = COALESCE($2, client_version)
     WHERE account_id = $3 AND device_id = $4`,
    [body.platform ?? null, body.clientVersion ?? null, auth.accountId, auth.deviceId],
  );
  const device = await selectDevice(services.db, auth.accountId, auth.deviceId);
  if (device === null) throw new Error("the authenticated device row disappeared");
  return { status: 200, body: toRelayDevice(device) };
}

/**
 * Only an untrusted row can be cleared (detailed design §2.4): removing a device
 * that the trust chain has admitted is a `device.remove` entry, not an
 * administrative delete.
 */
async function deleteDevice(request: RelayRequest, services: RelayServices): Promise<RelayResponse> {
  const auth = await requireDevice(services, request, "active");
  const deviceId = request.params.deviceId ?? "";
  const target = await selectDevice(services.db, auth.accountId, deviceId);
  if (target === null) throw notFound("no such device");
  if (target.relayState !== "pending") {
    throw forbidden("RELAY_FORBIDDEN", "only a device that is still pending can be deleted");
  }
  await services.db.tx(async (q) => {
    await revokeDeviceSessions(q, { accountId: auth.accountId, deviceId, now: services.now() });
    await q.query("DELETE FROM devices WHERE account_id = $1 AND device_id = $2", [auth.accountId, deviceId]);
    await recordAudit(q, services.now(), {
      kind: "device.cleared",
      outcome: "ok",
      accountId: auth.accountId,
      deviceId,
    });
  });
  return { status: 204 };
}
