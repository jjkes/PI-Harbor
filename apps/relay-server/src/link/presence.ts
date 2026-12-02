import type { LinkFrame } from "@pi-harbor/shared/relay";
import type { RelayDb } from "../db/relay-db.js";

/*
 * The online view of an account (detailed design §2.8). `online` lives only in
 * memory, because it is true exactly while a ready long connection exists.
 * `sharing` and `signedOut` are also mirrored into the device row, so a device
 * that is offline — or a relay that just restarted — still reports the state its
 * owner last claimed. That fallback is what lets a peer finish a withdrawal
 * (summary design §9.8) instead of guessing.
 */

export interface PresenceEntry {
  readonly online: boolean;
  readonly sharing: boolean;
  readonly signedOut: boolean;
}

export interface PresenceDevice {
  readonly deviceId: string;
  readonly entry: PresenceEntry;
}

export interface PresenceOptions {
  readonly db: RelayDb;
  readonly now: () => number;
  /** Pushes one frame to the account's other ready connections. */
  readonly deliver: (accountId: string, frame: LinkFrame, exceptDeviceId: string) => void;
}

export interface Presence {
  /** The current view: memory first, the device row as the fallback. */
  view(accountId: string, deviceId: string): PresenceEntry;
  online(accountId: string, deviceId: string): boolean;
  /** Every device of the account, in the order the device list uses. */
  devices(accountId: string): readonly PresenceDevice[];
  /** A long connection became ready; the other devices hear about it. */
  connect(accountId: string, deviceId: string): PresenceEntry;
  /** A long connection ended. */
  disconnect(accountId: string, deviceId: string): void;
  /** `presence.set`: memory and the device row, then `presence.changed` to the others. */
  report(accountId: string, deviceId: string, input: { sharing: boolean; signedOut?: boolean }): PresenceEntry;
  /** What a device receives on `ready`: the state of every device it shares an account with. */
  snapshot(accountId: string): readonly LinkFrame[];
}

const DEFAULT_STATE = { sharing: false, signedOut: false } as const;

interface ReportedState {
  sharing: boolean;
  signedOut: boolean;
}

export function createPresence(options: PresenceOptions): Presence {
  const { db } = options;
  /** Per account, the state each device last reported while it was connected. */
  const reported = new Map<string, Map<string, ReportedState>>();
  /** Per account, the devices that currently hold a ready long connection. */
  const online = new Map<string, Set<string>>();

  const selectRow = db.connection.prepare(
    "SELECT sharing, signed_out FROM devices WHERE account_id = ? AND device_id = ?",
  );
  const selectDevices = db.connection.prepare(
    "SELECT device_id, sharing, signed_out FROM devices WHERE account_id = ? ORDER BY created_at, device_id",
  );
  const touch = db.connection.prepare("UPDATE devices SET last_seen_at = ? WHERE account_id = ? AND device_id = ?");
  const writeState = db.connection.prepare(
    "UPDATE devices SET sharing = ?, signed_out = ?, last_seen_at = ? WHERE account_id = ? AND device_id = ?",
  );

  function isOnline(accountId: string, deviceId: string): boolean {
    return online.get(accountId)?.has(deviceId) === true;
  }

  function stateOf(accountId: string, deviceId: string): ReportedState | null {
    const fromMemory = reported.get(accountId)?.get(deviceId);
    if (fromMemory !== undefined) return fromMemory;
    const row = selectRow.get(accountId, deviceId);
    if (row === undefined) return null;
    const state: ReportedState = { sharing: Number(row.sharing) !== 0, signedOut: Number(row.signed_out) !== 0 };
    remember(accountId, deviceId, state);
    return state;
  }

  function remember(accountId: string, deviceId: string, state: ReportedState): void {
    let devices = reported.get(accountId);
    if (devices === undefined) {
      devices = new Map();
      reported.set(accountId, devices);
    }
    devices.set(deviceId, state);
  }

  function entryOf(accountId: string, deviceId: string): PresenceEntry {
    const state = stateOf(accountId, deviceId) ?? DEFAULT_STATE;
    return { online: isOnline(accountId, deviceId), sharing: state.sharing, signedOut: state.signedOut };
  }

  function changed(deviceId: string, entry: PresenceEntry): LinkFrame {
    return { type: "presence.changed", deviceId, online: entry.online, sharing: entry.sharing, signedOut: entry.signedOut };
  }

  function announce(accountId: string, deviceId: string): void {
    options.deliver(accountId, changed(deviceId, entryOf(accountId, deviceId)), deviceId);
  }

  return {
    view: entryOf,
    online: isOnline,
    devices(accountId) {
      const rows = selectDevices.all(accountId);
      return rows.map((row: Record<string, unknown>) => {
        const deviceId = String(row.device_id);
        return { deviceId, entry: entryOf(accountId, deviceId) };
      });
    },
    connect(accountId, deviceId) {
      stateOf(accountId, deviceId);
      let devices = online.get(accountId);
      if (devices === undefined) {
        devices = new Set();
        online.set(accountId, devices);
      }
      devices.add(deviceId);
      touch.run(options.now(), accountId, deviceId);
      const entry = entryOf(accountId, deviceId);
      announce(accountId, deviceId);
      return entry;
    },
    disconnect(accountId, deviceId) {
      online.get(accountId)?.delete(deviceId);
      touch.run(options.now(), accountId, deviceId);
      announce(accountId, deviceId);
    },
    report(accountId, deviceId, input) {
      const previous = stateOf(accountId, deviceId) ?? DEFAULT_STATE;
      const state: ReportedState = { sharing: input.sharing, signedOut: input.signedOut ?? previous.signedOut };
      remember(accountId, deviceId, state);
      writeState.run(state.sharing ? 1 : 0, state.signedOut ? 1 : 0, options.now(), accountId, deviceId);
      const entry = entryOf(accountId, deviceId);
      announce(accountId, deviceId);
      return entry;
    },
    snapshot(accountId) {
      return selectDevices
        .all(accountId)
        .map((row: Record<string, unknown>) => changed(String(row.device_id), entryOf(accountId, String(row.device_id))));
    },
  };
}
