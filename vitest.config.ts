import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // A test on a large file may take several runs, and a busy machine makes
    // each of them slower. Hanging tests still end, only later.
    testTimeout: 60_000,
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "test/**/*.test.ts"],
  },
});
