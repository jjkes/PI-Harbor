import { defineConfig } from "vitest/config";

/*
 * The app's Node-side tests: the crypto port against the shared vectors, the
 * generated relay configuration, and the bundle dependency guard. No test here
 * starts a React Native runtime; the device-only checks are T-MC-18 (design
 * §9) and need an emulator.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    environment: "node",
    // Keep the icons real while the screen tests replace the native SVG renderer.
    server: { deps: { inline: [/lucide-react-native/] } },
  },
});
