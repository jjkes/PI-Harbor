/*
 * The React Native preset transforms modules but does not cover the
 * `export * as ns from "..."` syntax. `typebox` — reached through
 * `@pi-harbor/relay-client` and `@pi-harbor/racp` — ships that syntax in its
 * ESM build, and the CommonJS transform aborts on it without this plugin.
 * Plugins run before presets, so the namespace export is rewritten first.
 */
module.exports = {
  presets: ["module:@react-native/babel-preset"],
  plugins: ["@babel/plugin-transform-export-namespace-from"],
};
