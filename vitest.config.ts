import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@bell-a11y/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["packages/*/src/**/*.test.ts"],
    // NVDA tests take over the keyboard and screen; run them with `npm run test:nvda`.
    exclude: ["**/node_modules/**", "**/*.nvda.test.ts"],
    // Many files drive headless Chromium in parallel; 5 s is too tight under load.
    testTimeout: 15_000,
  },
});
