import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.nvda.test.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    maxConcurrency: 1,
    // Never keep driving the user's desktop after something went wrong.
    bail: 1,
    testTimeout: 60_000,
    hookTimeout: 120_000,
    teardownTimeout: 60_000,
  },
});
