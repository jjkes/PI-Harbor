import { recordAudit } from "../audit/events.js";
import { DeviceSelfPatchSchema, type RelayDevice, type RelayDeviceState } from "@pi-harbor/shared/relay";
import { revokeDeviceSessions } from "../auth/tokens.js";
import type { RelayDb } from "../db/relay-db.js";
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

function selectDevice(db: RelayDb, accountId: string, deviceId: string): DeviceRecord | null {
  const row = db.connection
    .prepare(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE account_id = ? AND device_id = ?`)
    .get(accountId, deviceId);
  return row === undefined ? null : toDeviceRecord(row);
}

/**
 * An `active` device sees the whole account; a `pending` one sees only itself,
 * so an unpaired install learns nothing about the other devices (detailed
 * design §2.4, summary §8.5).
 */
function listDevices(request: RelayRequest, services: RelayServices): RelayResponse {
  const auth = requireDevice(services, request);
  const rows =
    auth.relayState === "active"
      ? services.db.connection
          .prepare(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE account_id = ? ORDER BY created_at, device_id`)
          .all(auth.accountId)
      : services.db.connection
          .prepare(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE account_id = ? AND device_id = ?`)
          .all(auth.accountId, auth.deviceId);
  return { status: 200, body: { devices: rows.map((row: Record<string, unknown>) => toRelayDevice(toDeviceRecord(row))) } };
}

function patchSelf(request: RelayRequest, services: RelayServices): RelayResponse {
  const auth = requireDevice(services, request);
  const body = validate(DeviceSelfPatchSchema, request.body, "the device update");
  services.db.connection
    .prepare("UPDATE devices SET platform = COALESCE(?, platform), client_version = COALESCE(?, client_version) WHERE account_id = ? AND device_id = ?")
    .run(body.platform ?? null, body.clientVersion ?? null, auth.accountId, auth.deviceId);
  const device = selectDevice(services.db, auth.accountId, auth.deviceId);
  if (device === null) throw new Error("the authenticated device row disappeared");
  return { status: 200, body: toRelayDevice(device) };
}

/**
 * Only an untrusted row can be cleared (detailed design §2.4): removing a device
 * that the trust chain has admitted is a `device.remove` entry, not an
 * administrative delete.
 */
function deleteDevice(request: RelayRequest, services: RelayServices): RelayResponse {
  const auth = requireDevice(services, request, "active");
  const deviceId = request.params.deviceId ?? "";
  const target = selectDevice(services.db, auth.accountId, deviceId);
  if (target === null) throw notFound("no such device");
  if (target.relayState !== "pending") {
    throw forbidden("RELAY_FORBIDDEN", "only a device that is still pending can be deleted");
  }
  services.db.tx("immediate", () => {
    revokeDeviceSessions(services.db, { accountId: auth.accountId, deviceId, now: services.now() });
    services.db.connection.prepare("DELETE FROM devices WHERE account_id = ? AND device_id = ?").run(auth.accountId, deviceId);
    recordAudit(services.db.connection, services.now(), {
      kind: "device.cleared",
      outcome: "ok",
      accountId: auth.accountId,
      deviceId,
    });
  });
  return { status: 204 };
}
