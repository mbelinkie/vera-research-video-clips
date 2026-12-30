import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Embedded PGlite instances use substantial WASM memory. Running too many
    // database-heavy suites at once can starve each other and cause timeouts.
    maxWorkers: 2,
    include: [
      "apps/**/*.test.ts",
      "apps/web/**/*.test.tsx",
      "packages/**/*.test.ts",
      "scripts/**/*.test.ts",
      "tests/heavy-use/**/*.test.ts",
      "tests/infra/**/*.test.ts",
      "tests/integration/**/*.test.ts",
      "tests/perf/**/*.test.ts",
    ],
    // Several suites create and migrate independent PGlite catalogs. Bounding
    // file workers prevents migration/FFmpeg contention from turning the
    // existing per-test timeout into a machine-load race as the schema grows.
    maxWorkers: 4,
    // The Mac's shared validation slot is much slower than CI and sets
    // VERA_TEST_TIMEOUT_MS (2 minutes) for its own runs only. CI never sets it,
    // so the 15 s limit still catches real slowdowns there.
    testTimeout: Number(process.env.VERA_TEST_TIMEOUT_MS) || 15_000,
  },
});
