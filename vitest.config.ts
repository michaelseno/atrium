import { defineConfig, configDefaults } from "vitest/config";
import react from "@vitejs/plugin-react";

const exclude = [...configDefaults.exclude, ".claude/**"];

export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      {
        test: {
          name: "server",
          environment: "node",
          include: ["tests/server/**/*.test.ts"],
          exclude,
          // Token-accounting buckets are local-time (design 2026-12-01 addendum 6): pin a DST-observing zone.
          env: { TZ: "America/New_York" },
        },
      },
      {
        test: {
          name: "e2e",
          environment: "node",
          include: ["tests/e2e/**/*.test.ts"],
          exclude,
          // Builds dist/web if missing: the e2e reads the control token from the served index.html.
          globalSetup: ["tests/e2e/harness/global-setup.ts"],
          testTimeout: 120_000,
          hookTimeout: 60_000,
        },
      },
      {
        plugins: [react()],
        test: {
          name: "web",
          environment: "jsdom",
          include: ["tests/web/**/*.test.{ts,tsx}"],
          exclude,
          setupFiles: ["tests/web/setup.ts"],
        },
      },
    ],
  },
});
