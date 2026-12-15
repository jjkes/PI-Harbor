// Main receives this literal from electron-vite. Direct imports outside a
// desktop build (e.g. Node tests) must not fall back to a development relay.
declare const __PI_RELAY_CONFIG__: Readonly<{
  relayOrigin: string | null;
  displayName: string | null;
}>;

export const RELAY_CONFIG = Object.freeze(
  typeof __PI_RELAY_CONFIG__ === "undefined"
    ? { relayOrigin: null, displayName: null }
    : __PI_RELAY_CONFIG__,
);
