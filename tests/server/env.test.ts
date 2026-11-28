import { describe, it, expect } from "vitest";
import { buildChildEnv } from "../../src/server/runners/env";

describe("buildChildEnv", () => {
  const parent = { PATH: "/bin", HOME: "/h", AWS_SECRET_ACCESS_KEY: "x", GH_TOKEN: "y", ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: "/c", MY_VAR: "v" };
  it("keeps only the base allow-list plus declared names", () => {
    expect(buildChildEnv([], parent)).toEqual({ PATH: "/bin", HOME: "/h" });
    expect(buildChildEnv(["MY_VAR"], parent)).toEqual({ PATH: "/bin", HOME: "/h", MY_VAR: "v" });
  });
  it("never passes the API key or config dir, and ignores malformed names", () => {
    expect(buildChildEnv(["ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR", "BAD-NAME", "GH TOKEN"], parent)).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});
