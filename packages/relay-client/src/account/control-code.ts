import type { DeviceDescriptor, RelayDevice } from "@pi-harbor/shared/relay";
import type { CryptoProvider } from "../protocol/crypto.js";
import { decodeBase64Url } from "../protocol/encoding.js";
import { deviceIdFromSignPub } from "../protocol/ids.js";
import type { TrustState } from "../protocol/ledger-fold.js";
import { invalidRequest } from "./errors.js";
import type { AccountDocument } from "./store.js";

/** Rejection sampling gives each digit exactly 25 possible byte values. */
export function mintControlCode(crypto: CryptoProvider): string {
  let code = "";
  while (code.length < 6) {
    for (const byte of crypto.randomBytes(6 - code.length)) {
      if (byte < 250) code += String(byte % 10);
    }
  }
  return code;
}

function sameKeys(a: DeviceDescriptor, b: DeviceDescriptor): boolean {
  return a.deviceId === b.deviceId && a.signPub === b.signPub && a.noisePub === b.noisePub && a.wrapPub === b.wrapPub;
}

export function matchesLedgerIdentity(device: DeviceDescriptor, trust: TrustState): boolean {
  const signed = trust.devices.get(device.deviceId)?.descriptor;
  return signed !== undefined && sameKeys(device, signed) && device.hostId === signed.hostId;
}

export function verifyController(
  device: DeviceDescriptor,
  selfId: string,
  devices: readonly RelayDevice[],
  crypto: CryptoProvider,
): void {
  const signPub = decodeBase64Url(device.signPub, 32);
  const rows = devices.filter((row) => row.deviceId === device.deviceId);
  const row = rows[0];
  // The relay's device table does not store Host IDs or descriptor creation times.
  if (device.deviceId === selfId || signPub === null || deviceIdFromSignPub(signPub, crypto) !== device.deviceId ||
      rows.length !== 1 || !row || row.relayState === "blocked" || !sameKeys(device, row) ||
      (row.hostId !== null && row.hostId !== device.hostId) || (device.hostId !== null && device.wrapPub === null)) {
    throw invalidRequest("control device identity mismatch");
  }
}

export function authorizedControllers(document: AccountDocument, self: DeviceDescriptor, trust: TrustState): string[] {
  if (self.hostId === null || self.wrapPub === null || document.accountId !== trust.account ||
      document.identity?.deviceId !== self.deviceId || !matchesLedgerIdentity(self, trust)) return [];
  const ids = new Set<string>();
  for (const grant of document.controlGrants ?? []) {
    const peer = trust.devices.get(grant.deviceId)?.descriptor;
    if (grant.accountId === trust.account && grant.genesisHash === trust.genesisHash &&
        grant.localDeviceId === self.deviceId && grant.hostId === self.hostId && grant.deviceId !== self.deviceId &&
        peer?.signPub === grant.signPub && peer.noisePub === grant.noisePub) ids.add(grant.deviceId);
  }
  return [...ids];
}
