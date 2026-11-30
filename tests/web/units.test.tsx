import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { agoText, deriveTitle, excerpt, formatDuration, relTime, stageStep, waitReasonText } from "../../src/web/format";
import { nowLine, nowText } from "../../src/web/nowline";
import { buildNeedsYou } from "../../src/web/shell/ShellContext";
import { feedSentence } from "../../src/web/components/ActivityFeed";
import { roleInfo, subtaskSteps } from "../../src/web/roles";
import { StepProgress } from "../../src/web/components/StepProgress";
import { activityWith, engineError, escalation, finalApproval, msg, task } from "./helpers";

describe("format", () => {
  it("derives task names from the first non-empty line, collapsed and cut on a word boundary", () => {
    expect(deriveTitle("\n\n  Add   a toggle \nmore")).toBe("Add a toggle");
    const long = "word ".repeat(30);
    const t = deriveTitle(long);
    expect(t.endsWith("…")).toBe(true);
    expect(t.length).toBeLessThanOrEqual(81);
    expect(t).not.toMatch(/wor…$/);
  });
  it("relative time floors future timestamps at 'now'", () => {
    const now = Date.parse("2026-11-28T12:00:00Z");
    expect(relTime("2026-11-28T12:05:00Z", now)).toBe("now");
    expect(relTime("2026-11-28T11:59:30Z", now)).toBe("now");
    expect(relTime("2026-11-28T11:50:00Z", now)).toBe("10m");
    expect(relTime("2026-11-28T09:00:00Z", now)).toBe("3h");
    expect(relTime("2026-11-26T12:00:00Z", now)).toBe("2d");
    expect(agoText("2026-11-28T11:56:00Z", now)).toBe("4m ago");
  });
  it("formats durations", () => {
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(190_000)).toBe("3m 10s");
    expect(formatDuration(3_840_000)).toBe("1h 4m");
  });
  it("maps stages to the 6 steps", () => {
    expect(["refining", "planning", "building", "final_review", "awaiting_approval", "releasing", "pr_opened", "cancelled"].map(stageStep))
      .toEqual([1, 2, 3, 4, 5, 6, 7, 0]);
  });
  it("explains wait reasons", () => {
    expect(waitReasonText("budget:task")).toMatch(/run allowance/);
    expect(waitReasonText(undefined)).toBe("waiting for Claude");
  });
  it("strips Markdown markers in excerpts", () => {
    expect(excerpt("## **Hi** `x`", 140)).toBe("Hi x");
  });
});

describe("roles", () => {
  it("resolves subtask steps from area and tags (mirror of pipelines/sdlc.json)", () => {
    expect(subtaskSteps("frontend", ["ui", "security"])).toEqual(["dev-frontend", "design-reviewer", "security-reviewer", "qa"]);
    expect(subtaskSteps("backend", [])).toEqual(["dev-backend", "qa"]);
    const pipeline = JSON.parse(fs.readFileSync("pipelines/sdlc.json", "utf8"));
    expect(pipeline.subtask.steps.map((s: { role: string }) => s.role)).toEqual(["dev-{area}", "design-reviewer", "security-reviewer", "qa"]);
  });
  it("renders unknown roles generically", () => {
    expect(roleInfo("data-wrangler").name).toBe("Data Wrangler");
    expect(roleInfo("data-wrangler").initials).toBe("DA");
  });
});

describe("NowLine rules", () => {
  const now = Date.parse("2026-11-28T12:00:00Z");
  it("rule 1: needs-you wins", () => {
    const [item] = buildNeedsYou([finalApproval()], [], {});
    expect(nowText(nowLine({ task: task({ stage: "awaiting_approval" }), item, activity: activityWith([]) })!)).toBe("Waiting for you: Approve release.");
  });
  it("rule 2 & 3: role activity on this task", () => {
    expect(nowText(nowLine({ task: task({ stage: "refining" }), activity: activityWith([{ role: "po", state: "working", taskId: "t1" }]), now })!))
      .toBe("Product owner is writing a reply · nothing needed from you yet.");
    expect(nowText(nowLine({ task: task(), activity: activityWith([{ role: "qa", state: "queued", taskId: "t1" }]), now })!))
      .toBe("QA is up next · nothing needed from you.");
    expect(nowText(nowLine({ task: task(), activity: activityWith([{ role: "qa", state: "waiting", taskId: "t1", reason: "limit" }]), now })!))
      .toBe("QA is paused: Claude rate limit · resumes automatically, nothing needed from you.");
    expect(nowText(nowLine({ task: task(), activity: activityWith([{ role: "qa", state: "working", taskId: "t1", since: "2026-11-28T11:58:00Z" }]), now })!))
      .toBe("QA is running tests · started 2m ago · nothing needed from you.");
  });
  it("rules 4–7", () => {
    const a = activityWith([]);
    expect(nowText(nowLine({ task: task({ stage: "releasing" }), activity: a })!)).toMatch(/^Pushing the branch/);
    const pr = nowLine({ task: task({ stage: "pr_opened", prUrl: "https://x/pr/1" }), activity: a })!;
    expect(pr.text).toBe("Pull request opened.");
    expect(pr.prUrl).toBe("https://x/pr/1");
    expect(nowLine({ task: task({ stage: "pr_opened", prUrl: "file:///etc" }), activity: a })!.prUrl).toBeUndefined();
    expect(nowText(nowLine({ task: task({ stage: "cancelled" }), activity: a })!)).toBe("Cancelled. The branch and worktree were kept.");
    expect(nowText(nowLine({ task: task(), activity: a })!)).toBe("Between steps — the next agent starts shortly · nothing needed from you.");
  });
  it("activity error → Status unavailable; loading → undefined (skeleton)", () => {
    expect(nowText(nowLine({ task: task(), activityFailed: true })!)).toBe("Status unavailable.");
    expect(nowLine({ task: task() })).toBeUndefined();
  });
});

describe("needs-you items", () => {
  it("classifies approve / decision / problem / lock / reply", () => {
    const items = buildNeedsYou(
      [finalApproval(), escalation(), engineError()],
      [task({ id: "a", stage: "refining", readyToLock: 1 }), task({ id: "b", stage: "refining" }), task({ id: "c", stage: "refining" }), task({ id: "d", stage: "refining" })],
      { b: [msg("1", "po", "q?", "2026-11-28T10:00:00Z", "b")], c: [msg("2", "po", "q", "x", "c"), msg("3", "owner", "a", "y", "c")], d: [] },
    );
    expect(items.map((i) => `${i.kind}:${i.key}`)).toEqual(["approve:d-d3", "decision:d-d1", "problem:d-d2", "lock:t-a", "reply:t-b"]);
  });
});

describe("activity feed sentences", () => {
  const e = (type: string, payload: object) => ({ id: 1, taskId: "t1", type, payload });
  it("renders the listed types and hides the rest", () => {
    expect(feedSentence(e("stage_changed", { to: "final_review" }), "Dark mode")!.text).toBe("Dark mode moved to Final QA");
    expect(feedSentence(e("job_finished", { role: "security-reviewer", status: "changes_requested" }), "X")!.text).toBe("Security reviewer asked for changes on X");
    expect(feedSentence(e("job_failed", { role: "qa" }), "X")).toEqual({ text: "QA failed on X", tone: "failed" });
    expect(feedSentence(e("job_waiting", { role: "qa", reason: "budget:week" }), "X")!.text).toBe("QA is waiting (the weekly Claude limit is reached)");
    expect(feedSentence(e("commit", { sha: "abcdef123" }), "X")!.text).toBe("Commit abcdef1 on X");
    expect(feedSentence(e("subtask_created", { title: "API" }), "X")!.text).toBe("Architect added subtask “API”");
    expect(feedSentence(e("job_enqueued", {}), "X")).toBeNull();
    expect(feedSentence(e("job_finished", { role: "qa", status: "done", summary: "y".repeat(200) }), "X")!.text.length).toBeLessThan(110);
  });
});

describe("StepProgress", () => {
  it("marks steps with hidden state text and aria-current; needs-you uses the needs state", () => {
    const { container, rerender } = render(<StepProgress stage="final_review" />);
    const lis = () => Array.from(container.querySelectorAll("li")).map((li) => li.textContent);
    expect(lis()).toEqual(["Refine, completed", "Plan, completed", "Build, completed", "Final QA, current", "Approve, not started", "PR, not started"]);
    expect(container.querySelector('[aria-current="step"]')!.textContent).toMatch(/^Final QA/);
    rerender(<StepProgress stage="awaiting_approval" needsYou />);
    expect(lis()[4]).toBe("Approve, needs you");
    rerender(<StepProgress stage="cancelled" />);
    expect(container.querySelectorAll(".step-upcoming")).toHaveLength(6);
    expect(container.textContent).toContain("Cancelled");
  });
});

describe("cross-cutting guards", () => {
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(path.join(dir, d.name)) : [path.join(dir, d.name)]).filter((f) => !/ 2(\.|$)/.test(f));
  it("X4: no dangerouslySetInnerHTML anywhere in src/web", () => {
    for (const f of files("src/web").filter((f) => /\.(tsx?|html)$/.test(f))) {
      expect(fs.readFileSync(f, "utf8"), f).not.toMatch(/dangerouslySetInnerHTML|innerHTML\s*=/);
    }
  });
  it("X4: the api.ts token handling matches the pinned block from the base commit (ab48b4f)", () => {
    const api = fs.readFileSync("src/web/api.ts", "utf8");
    const start = api.indexOf("/** Read once");
    const end = api.indexOf("const enc =");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(api.slice(start, end)).toBe(PINNED_TOKEN_BLOCK);
  });
  it("X3: only the working glyph animates, and reduced motion turns all animation off", () => {
    const css = fs.readFileSync("src/web/styles.css", "utf8");
    const animations = css.match(/animation:[^;]+;/g) ?? [];
    expect(animations.filter((a) => !/none/.test(a))).toEqual(["animation: atrium-pulse 1.6s ease-in-out infinite;"]);
    expect(css).toMatch(/\.glyph-working \{ animation: atrium-pulse/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after \{ animation: none !important; transition: none !important;/);
    expect((css.match(/transition:[^;]+;/g) ?? []).filter((t) => !/none/.test(t))).toEqual([]);
  });
  it("tokens: light is the default, dark only via data-theme, prefers-color-scheme is not used", () => {
    const css = fs.readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/:root,\s*:root\[data-theme="light"\]/);
    expect(css).toMatch(/:root\[data-theme="dark"\]/);
    expect(css).not.toMatch(/prefers-color-scheme/);
  });
  it("non-text indicators --border-strong and --idle-solid reach ≥ 3:1 against surface and ground in both themes", () => {
    const css = fs.readFileSync("src/web/styles.css", "utf8");
    const block = (sel: RegExp) => { const m = sel.exec(css); expect(m).not.toBeNull(); return m![1]!; };
    const light = block(/:root,\s*:root\[data-theme="light"\]\s*\{([^}]*)\}/);
    const dark = block(/:root\[data-theme="dark"\]\s*\{([^}]*)\}/);
    const token = (b: string, name: string) => {
      const m = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(b);
      expect(m, name).not.toBeNull();
      return m![1]!;
    };
    const lum = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number]; return (x + 0.05) / (y + 0.05); };
    for (const b of [light, dark]) {
      for (const fg of ["--border-strong", "--idle-solid"]) {
        for (const bg of ["--surface", "--ground"]) {
          expect(ratio(token(b, fg), token(b, bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });
  it("localStorage keys are limited to the allowed set", () => {
    const src = files("src/web").filter((f) => /\.tsx?$/.test(f)).map((f) => fs.readFileSync(f, "utf8")).join("\n");
    const keys = new Set(src.match(/"atrium\.[a-zA-Z.]+"/g));
    expect([...keys].sort()).toEqual(['"atrium.lastProject"', '"atrium.tasks.project"', '"atrium.theme"', '"atrium.timeline.system"']);
    // Only storage.ts touches localStorage (every access wrapped in try/catch).
    const direct = files("src/web").filter((f) => /\.tsx?$/.test(f) && !f.endsWith("storage.ts") && /localStorage/.test(fs.readFileSync(f, "utf8")));
    expect(direct).toEqual([]);
  });
});

/** Verbatim token block of src/web/api.ts at ab48b4f (token from the meta tag, X-Atrium-Token on mutations only). */
const PINNED_TOKEN_BLOCK = `/** Read once; never logged, never put in a URL. */
const token: string =
  (typeof document !== "undefined" && document.querySelector('meta[name="atrium-token"]')?.getAttribute("content")) || "";

async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (method !== "GET") {
    headers["X-Atrium-Token"] = token;
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON body */
  }
  if (!res.ok) {
    const msg = (json as { error?: string } | null)?.error ?? \`Request failed (\${res.status})\`;
    throw new ApiError(res.status, msg);
  }
  return json as T;
}

`;
