const path = require("node:path");
const { getDefaultConfig, mergeConfig } = require("@react-native/metro-config");

/*
 * Metro for the app inside the pnpm workspace (android app design §3.1).
 *
 * The app may resolve only `@pi-harbor/shared`, `@pi-harbor/racp/client`,
 * `@pi-harbor/relay-client/{protocol,account}` and `@pi-harbor/i18n` from the
 * workspace; everything else comes from npm. `T-MC-10` in
 * `src/platform/bundle-dependencies.test.ts` enforces the same allowlist, so a
 * new import cannot quietly pull server code into the bundle.
 */
const workspaceRoot = path.resolve(__dirname, "../..");
const allowedWorkspacePackages = [
  "@pi-harbor/shared",
  "@pi-harbor/racp",
  "@pi-harbor/relay-client",
  "@pi-harbor/i18n",
];

const defaultConfig = getDefaultConfig(__dirname);

/** @type {import('@react-native/metro-config').MetroConfig} */
const config = {
  // The workspace packages are symlinked into `node_modules`; Metro has to be
  // told to watch and resolve through the repository root.
  watchFolders: [workspaceRoot],
  resolver: {
    ...defaultConfig.resolver,
    nodeModulesPaths: [path.resolve(__dirname, "node_modules"), path.resolve(workspaceRoot, "node_modules")],
    resolveRequest: (context, moduleName, platform) => {
      const isWorkspaceImport = moduleName.startsWith("@pi-harbor/");
      if (isWorkspaceImport) {
        const allowed = allowedWorkspacePackages.some(
          (name) => moduleName === name || moduleName.startsWith(`${name}/`),
        );
        if (!allowed) {
          throw new Error(
            `@pi-harbor/mobile may not bundle ${moduleName}: the allowed workspace packages are ${allowedWorkspacePackages.join(", ")} (android app design §3.1)`,
          );
        }
      }
      return context.resolveRequest(context, moduleName, platform);
    },
  },
};

module.exports = mergeConfig(defaultConfig, config);
