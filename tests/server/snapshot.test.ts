import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildSnapshot, summarizeSnapshot, type GhExec } from "../../src/server/context/snapshot";
import type { Project } from "../../src/server/projects/registry";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-snap-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sh = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" }).toString();
let n = 0;

/** A working clone with one commit on main, pushed to a bare origin. */
function mkRepo(withOrigin = true): { dir: string; origin: string } {
  const origin = path.join(tmp, `o${n}.git`);
  const dir = path.join(tmp, `w${n++}`);
  fs.mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  sh(dir, "add", "."); sh(dir, "commit", "-qm", "init");
  if (withOrigin) {
    sh(tmp, "init", "-q", "--bare", "-b", "main", origin);
    sh(dir, "remote", "add", "origin", origin);
    sh(dir, "push", "-q", "-u", "origin", "main");
  }
  return { dir, origin };
}
const proj = (dir: string, githubRepo: string | null = "me/x"): Project => ({
  id: "p1", name: "x", path: dir, github_repo: githubRepo, created_at: "",
  settings: { commands: { test: "t" }, deniedPaths: [], defaultBranch: "main" },
});
const okGh = (data: Record<string, unknown>): GhExec => async (args) => {
  const key = args.slice(0, 2).join(" ") + (args.includes("merged") ? " merged" : "");
  return { stdout: JSON.stringify(data[key] ?? []), code: 0 };
};

describe("snapshot", () => {
  it("reads local state", async () => {
    const { dir } = mkRepo();
    fs.writeFileSync(path.join(dir, "a.txt"), "changed\n");
    fs.writeFileSync(path.join(dir, "new.txt"), "n\n");
    fs.mkdirSync(path.join(dir, "docs/product"), { recursive: true });
    fs.writeFileSync(path.join(dir, "docs/product/spec.md"), "s");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "agents rules");
    let s = await buildSnapshot(proj(dir), { gh: okGh({}) });
    expect(s.local.branch).toBe("main");
    expect(s.local.dirtyFiles).toContain("a.txt");
    expect(s.local.untracked).toContain("new.txt");
    expect(s.local.instructions).toBe("agents rules");
    expect(s.local.docsTree).toContain("docs/product/spec.md");
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), "claude rules");
    s = await buildSnapshot(proj(dir), { gh: okGh({}) });
    expect(s.local.instructions).toBe("claude rules");
    fs.rmSync(path.join(dir, "CLAUDE.md")); fs.rmSync(path.join(dir, "AGENTS.md"));
    s = await buildSnapshot(proj(dir), { gh: okGh({}) });
    expect(s.local.instructions).toBeNull();
  });

  it("degrades when gh fails", async () => {
    const { dir } = mkRepo();
    const s = await buildSnapshot(proj(dir), { gh: async () => ({ stdout: "", code: 1 }) });
    expect(s.github.available).toBe(false);
    expect(s.github.reason).toBeTruthy();
    expect(s.warnings.some((w) => w.includes("GitHub unavailable"))).toBe(true);
    const t = await buildSnapshot(proj(dir), { gh: async () => { throw new Error("boom"); } });
    expect(t.github.available).toBe(false);
  });

  it("no remote -> github unavailable", async () => {
    const { dir } = mkRepo(false);
    const s = await buildSnapshot(proj(dir, null), { gh: okGh({}) });
    expect(s.github.available).toBe(false);
    expect(s.github.reason).toBe("no GitHub remote");
    expect(s.warnings.some((w) => w.includes("GitHub unavailable"))).toBe(true);
  });

  it("warns when base behind origin", async () => {
    const { dir, origin } = mkRepo();
    const other = path.join(tmp, "other");
    sh(tmp, "clone", "-q", origin, other);
    fs.writeFileSync(path.join(other, "b.txt"), "b");
    sh(other, "add", "."); sh(other, "commit", "-qm", "more"); sh(other, "push", "-q", "origin", "main");
    const s = await buildSnapshot(proj(dir), { gh: okGh({}) });
    expect(s.divergence.behindBy).toBe(1);
    expect(s.divergence.aheadBy).toBe(0);
    expect(s.warnings).toContain("Base branch main is behind origin/main by 1 commit(s)");
  });

  it("flags overlapping open PR and issue", async () => {
    const { dir } = mkRepo();
    const gh = okGh({
      "pr list": [{ number: 7, title: "Add dark mode toggle to settings", headRefName: "dm" },
                  { number: 8, title: "Fix typo", headRefName: "t" }],
      "issue list": [{ number: 3, title: "Settings page dark theme", labels: [], updatedAt: "x" }],
    });
    const s = await buildSnapshot(proj(dir), { gh, taskText: "Implement dark mode in the settings screen" });
    expect(s.warnings).toContain("Possible overlap: PR #7");
    expect(s.warnings).toContain("Possible overlap: issue #3");
    expect(s.warnings.some((w) => w.includes("PR #8"))).toBe(false);
    expect(s.github.available).toBe(true);
    expect(s.github.openPrs).toHaveLength(2);
  });

  it("falls back to HEAD when local base branch is missing", async () => {
    const { dir, origin } = mkRepo();
    const other = path.join(tmp, "other2");
    sh(tmp, "clone", "-q", origin, other);
    fs.writeFileSync(path.join(other, "c.txt"), "c");
    sh(other, "add", "."); sh(other, "commit", "-qm", "more"); sh(other, "push", "-q", "origin", "main");
    sh(dir, "checkout", "-q", "-b", "feat");
    sh(dir, "branch", "-q", "-D", "main");
    const s = await buildSnapshot(proj(dir), { gh: okGh({}) });
    expect(s.divergence.behindBy).toBe(1);
    // S5: the label says what was compared.
    expect(s.warnings).toContain("HEAD is behind origin/main by 1 commit(s)");
    expect(s.warnings.some((w) => w.startsWith("Base branch"))).toBe(false);
    expect(s.warnings.some((w) => w.includes("Cannot compare"))).toBe(false);
  });

  it("warns when origin base ref is missing", async () => {
    const { dir } = mkRepo(false);
    const s = await buildSnapshot(proj(dir, null), { gh: okGh({}) });
    expect(s.warnings.some((w) => w.startsWith("Cannot compare main with origin/main:"))).toBe(true);
    expect(s.divergence).toEqual({ behindBy: 0, aheadBy: 0 });
  });

  it("fetch failure becomes a warning", async () => {
    const { dir, origin } = mkRepo();
    fs.rmSync(origin, { recursive: true, force: true });
    const s = await buildSnapshot(proj(dir), { gh: okGh({}) });
    expect(s.warnings.some((w) => w.startsWith("git fetch origin failed"))).toBe(true);
  });

  it("malformed gh JSON -> unavailable", async () => {
    const { dir } = mkRepo();
    const s = await buildSnapshot(proj(dir), { gh: async () => ({ stdout: "not json{", code: 0 }) });
    expect(s.github.available).toBe(false);
    expect(s.warnings.some((w) => w.includes("GitHub unavailable"))).toBe(true);
  });

  it("partial gh failure is all-or-nothing", async () => {
    const { dir } = mkRepo();
    const gh: GhExec = async (args) =>
      args[0] === "run" ? { stdout: "", code: 1 } : { stdout: JSON.stringify([{ number: 1, title: "x", headRefName: "b", labels: [], updatedAt: "" }]), code: 0 };
    const s = await buildSnapshot(proj(dir), { gh });
    expect(s.github.available).toBe(false);
    expect(s.github.issues).toEqual([]);
    expect(s.github.openPrs).toEqual([]);
  });

  it("caps instructions at 50KB", async () => {
    const { dir } = mkRepo();
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), "x".repeat(80 * 1024));
    const s = await buildSnapshot(proj(dir), { gh: okGh({}) });
    expect(s.local.instructions!.length).toBeLessThan(51 * 1024);
    expect(s.local.instructions).toContain("[truncated]");
    expect(s.warnings.some((w) => w.includes("truncated"))).toBe(true);
  });

  it("N1: summary lists at most 50 docs, keeps GitHub, and carries no project instructions", async () => {
    const { dir } = mkRepo();
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), "INSTR-MARKER\n");
    const s = await buildSnapshot(proj(dir), { gh: okGh({ "pr list": [{ number: 9, title: "PR-MARKER", headRefName: "b" }] }) });
    s.local.docsTree = Array.from({ length: 354 }, (_, i) => `docs/some/deep/path/document-${i}-with-a-long-descriptive-name.md`);
    const out = summarizeSnapshot(s);
    expect(out.match(/^- docs\//gm)).toHaveLength(50);
    expect(out).toContain("- … and 304 more");
    expect(out).toContain("PR-MARKER");
    expect(out).not.toContain("INSTR-MARKER");
    expect(s.local.instructions).toContain("INSTR-MARKER"); // still captured, delivered by buildRunRequest
  });

  it("summary is bounded", async () => {
    const { dir } = mkRepo();
    const many = Array.from({ length: 400 }, (_, i) => ({ number: i, title: "t".repeat(60) + i, headRefName: "b" }));
    const s = await buildSnapshot(proj(dir), { gh: okGh({ "pr list": many }) });
    const out = summarizeSnapshot(s);
    expect(out.length).toBeLessThanOrEqual(6000);
    expect(summarizeSnapshot(s, 500).length).toBeLessThanOrEqual(500);
  });
});
