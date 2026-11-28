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
          // Fastify's inject() (light-my-request) require()s the ESM-only `cookie@2`; Node < 22.12 needs this
          // flag for require(esm). It is the default from 22.12 on, so the flag is a no-op there. Tests only.
          execArgv: ["--experimental-require-module"],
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
          execArgv: ["--experimental-require-module"], // jsdom deps require() ESM on Node < 22.12
        },
      },
    ],
  },
});
