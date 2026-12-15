import { SIGNING_CONTEXTS } from "@pi-harbor/shared/relay";
import { describe, expect, it } from "vitest";
import { identityFromDevice, TEST_ORIGIN, testDevice } from "../../test/account-harness.js";
import { RelayError } from "./errors.js";
import { createDeviceIdentity, descriptorOf, fromStoredIdentity, loginProof, toStoredIdentity } from "./identity.js";
import { createNodeSigningPort } from "../node.js";
import { nodeCrypto } from "../protocol/node-crypto.js";
import { signingBytes, verifyContent } from "../protocol/signing.js";
import { signatureValid } from "../../test/account-harness.js";

const signing = createNodeSigningPort();
const clock = { now: () => Date.parse("2026-12-01T08:00:00.000Z") };

describe("device identity", () => {
  it("derives deviceId from signPub and keeps every public key", () => {
    const identity = createDeviceIdentity({
      crypto: nodeCrypto,
      platform: "darwin-arm64",
      label: "My Desktop",
      hostId: "host_1",
      now: clock.now,
    });
    expect(identity.signPub).toHaveLength(32);
    expect(identity.noisePub).toHaveLength(32);
    expect(identity.wrapPub).toHaveLength(32);
    expect(identity.deviceId).toMatch(/^[0-9a-hjkmnp-tv-z]{26}$/);
    expect(identity.wrapPub).not.toEqual(identity.noisePub);

    const descriptor = descriptorOf(identity);
    expect(descriptor.deviceId).toBe(identity.deviceId);
    expect(descriptor.wrapPub).not.toBeNull();
    expect(descriptor.hostId).toBe("host_1");
    expect(descriptor.createdAt).toBe("2026-12-01T08:00:00.000Z");
  });

  it("survives a store round trip", () => {
    const identity = createDeviceIdentity({
      crypto: nodeCrypto,
      platform: "test",
      label: "Round trip",
      now: clock.now,
    });
    const restored = fromStoredIdentity(toStoredIdentity(identity));
    expect(restored.deviceId).toBe(identity.deviceId);
    expect(restored.signSeed).toEqual(identity.signSeed);
    expect(restored.label).toBe("Round trip");
  });

  it("refuses a label or platform the schemas would reject", () => {
    expect(() =>
      createDeviceIdentity({ crypto: nodeCrypto, platform: "test", label: "  ", now: clock.now }),
    ).toThrow(RelayError);
    expect(() =>
      createDeviceIdentity({ crypto: nodeCrypto, platform: "x".repeat(33), label: "ok", now: clock.now }),
    ).toThrow(RelayError);
  });
});

describe("login proof", () => {
  const device = testDevice(11, "Proof device");
  const identity = identityFromDevice(device);
  const challenge = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

  it("signs { relayOrigin, deviceId, challenge } with pi-relay.login.v1", () => {
    const proof = loginProof(identity, signing, { relayOrigin: TEST_ORIGIN, challenge });
    expect(proof.challenge).toBe(challenge);

    const content = { relayOrigin: TEST_ORIGIN, deviceId: identity.deviceId, challenge };
    expect(verifyContent(nodeCrypto, SIGNING_CONTEXTS.login, content, device.signPub, proof.sig)).toBe(true);
    expect(signatureValid(device.signPub, signingBytes(SIGNING_CONTEXTS.login, content), proof.sig)).toBe(true);

    // The proof is bound to the origin, the device and the purpose.
    expect(
      verifyContent(
        nodeCrypto,
        SIGNING_CONTEXTS.login,
        { ...content, relayOrigin: "https://other.test" },
        device.signPub,
        proof.sig,
      ),
    ).toBe(false);
    expect(verifyContent(nodeCrypto, SIGNING_CONTEXTS.link, content, device.signPub, proof.sig)).toBe(false);
  });

  it("refuses to sign a challenge that is not 32 bytes", () => {
    let caught: unknown;
    try {
      loginProof(identity, signing, { relayOrigin: TEST_ORIGIN, challenge: "AAECAwQ" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RelayError);
    expect((caught as RelayError).code).toBe("RELAY_BAD_REQUEST");
    expect((caught as RelayError).marker).toBe("invalid_response");
  });
});
