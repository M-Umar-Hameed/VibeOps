import { defineConfig } from "vitest/config";

// Root suite is the server only; the app under app/ has its own vitest config.
export default defineConfig({
  // 60s default: this suite is integration-heavy (one Postgres, spawned
  // servers, embeddings) — 5s starves ordinary API tests under parallel load.
  // The embedded PGlite lane must be serial: parallel workers race for one data
  // dir and the loser's db stays undefined (EmbeddedDbLockedError). Enforced here,
  // not only by test-lane.mjs, so a bare `npx vitest` with the flag set is safe too.
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: "tests/global-setup.ts",
    setupFiles: ["tests/isolate-home.ts", "tests/worker-db.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: process.env.VIBEOPS_TEST_EMBEDDED !== "1",
  },
});
