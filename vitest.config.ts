import { defineConfig, configDefaults } from "vitest/config";

export default defineConfig({
  test: {
    passWithNoTests: true,
    exclude: [...configDefaults.exclude, ".claude/**"],
    // Fastify's inject() (light-my-request) require()s the ESM-only `cookie@2`; Node < 22.12 needs this
    // flag for require(esm). It is the default from 22.12 on, so the flag is a no-op there. Tests only.
    execArgv: ["--experimental-require-module"],
  },
});
