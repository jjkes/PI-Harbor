declare module "*.png" {
  const source: import("react-native").ImageSourcePropType;
  export default source;
}

// A clean checkout can be typechecked before a packager selects the relay.
// Metro still requires the real module emitted by build or build:release.
declare module "*/generated/relay-config" {
  export const RELAY_CONFIG: import("../platform/relay-config").RelayBuildConfig;
}
