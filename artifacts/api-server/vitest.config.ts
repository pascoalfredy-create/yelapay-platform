import { defineConfig } from "vitest/config";

const databaseUrl = process.env["TEST_DATABASE_URL"];
if (!databaseUrl) {
  throw new Error(
    "TEST_DATABASE_URL must point to a throwaway Postgres database (tables are truncated between tests).",
  );
}

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 20000,
    env: {
      DATABASE_URL: databaseUrl,
      SESSION_SECRET: "test-secret-not-for-production",
      COMMISSION_RATE: "0.015",
      LOG_LEVEL: "silent",
    },
  },
});
