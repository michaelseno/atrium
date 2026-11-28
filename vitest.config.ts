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
