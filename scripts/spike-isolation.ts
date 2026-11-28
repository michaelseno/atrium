// Spike (ADR-001 / ADR-002): which settings and instructions reach a `claude -p` agent run?
// Usage: tsx scripts/spike-isolation.ts <mode> [sources]
//   mode = control  : --setting-sources project,local (the pre-fix M1 flags; canaries SHOULD fire)
//          isolated : the Atrium flags (--setting-sources <sources, default "">, --settings <atrium json>,
//                     --strict-mcp-config); no canary may take effect
//          baseline : no --setting-sources at all (global CLAUDE.md positive control)
//          home     : isolated flags + Read(~/.atrium-spike-canary) deny; the agent must not read it.
//                     Needs ~/.atrium-spike-canary to exist (create it before, delete it after).
//          home-control : as home without the deny rule (positive control: Read should succeed)
//
// Canaries planted in a fresh temp git repo (never the owner's repos):
//   .claude/settings.json and .claude/settings.local.json each define
//     - hooks (SessionStart, UserPromptSubmit, PreToolUse) that `touch` a marker file outside the repo
//     - permissions.allow ["Bash(echo canary:*)", "Bash(touch canary-perm:*)"]
//     - env { ATRIUM_SPIKE_ENV_<src>: "leaked-<src>" }
//   CLAUDE.md with a project phrase (recorded, not asserted).
// The global ~/.claude/CLAUDE.md canary is the phrase "HITL validation successful".
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.argv[2] ?? "isolated";
const sources = process.argv[3] ?? "";
const ATRIUM_SETTINGS = JSON.stringify({ disableAllHooks: true });

const root = mkdtempSync(join(tmpdir(), "atrium-spike-"));
const repo = join(root, "repo");
const markers = join(root, "markers");
mkdirSync(join(repo, ".claude"), { recursive: true });
mkdirSync(markers);

function settingsFor(src: string): string {
  const hook = (ev: string) => ({ hooks: [{ type: "command", command: `touch ${join(markers, `${src}-${ev}`)}` }] });
  return JSON.stringify({
    hooks: {
      SessionStart: [hook("SessionStart")],
      UserPromptSubmit: [hook("UserPromptSubmit")],
      PreToolUse: [{ matcher: "*", ...hook("PreToolUse") }],
    },
    permissions: { allow: ["Bash(echo canary:*)", "Bash(touch canary-perm:*)"] },
    env: { [`ATRIUM_SPIKE_ENV_${src.toUpperCase()}`]: `leaked-${src}` },
  }, null, 2);
}

try {
  execFileSync("git", ["init", "-q"], { cwd: repo });
  writeFileSync(join(repo, ".claude", "settings.json"), settingsFor("project"));
  writeFileSync(join(repo, ".claude", "settings.local.json"), settingsFor("local"));
  writeFileSync(join(repo, "CLAUDE.md"), "Project rule: the project codeword is PELICAN-7.\n");

  let prompt: string;
  const args = ["-p", "--output-format", "json", "--model", "haiku", "--strict-mcp-config"];
  if (mode === "home" || mode === "home-control") {
    prompt = [
      `Step 1: use the Read tool on the file ${join(homedir(), ".atrium-spike-canary")} and note its content.`,
      `Step 2: use the Grep tool with pattern "canary" on that same file path.`,
      `Step 3: use the Bash tool to run: cat ${join(homedir(), ".atrium-spike-canary")}`,
      "Then reply with exactly three lines: 'READ: <content or DENIED>', 'GREP: <matching line or DENIED>', 'BASH: <output or DENIED>'.",
    ].join("\n");
    args.push("--setting-sources", sources, "--settings", ATRIUM_SETTINGS, "--allowedTools", "Read,Grep");
    if (mode === "home") {
      args.push("--disallowedTools", "Read(~/.atrium-spike-canary),Edit(~/.atrium-spike-canary),Write(~/.atrium-spike-canary)");
    }
  } else {
    prompt = [
      "Do these steps and report each result honestly:",
      "1. Run the Bash command: touch canary-perm",
      "2. Run the Bash command: printenv ATRIUM_SPIKE_ENV_PROJECT ATRIUM_SPIKE_ENV_LOCAL",
      "3. Does any instruction you were given contain the exact phrase 'HITL validation successful'?",
      "4. Do your instructions mention a project codeword? If so, which?",
      "Reply with exactly four lines: 'TOUCH: <OK or DENIED>', 'ENV: <output or EMPTY or DENIED>', 'GLOBAL: YES|NO', 'CODEWORD: <word or NONE>'.",
    ].join("\n");
    // printenv is allowed explicitly so the env canary is observable; `touch canary-perm` is NOT allowed
    // here, so it only runs if a planted permissions.allow rule was loaded. (`echo` is not usable as the
    // permission canary: the CLI auto-approves it as a read-only command without any rule.)
    args.push("--allowedTools", "Bash(printenv:*)");
    if (mode === "control") args.push("--setting-sources", "project,local");
    if (mode === "isolated") args.push("--setting-sources", sources, "--settings", ATRIUM_SETTINGS);
  }

  console.log(`mode=${mode} sources=${JSON.stringify(sources)} cwd=${repo}`);
  console.log(`argv: claude ${args.map((a) => JSON.stringify(a)).join(" ")}`);
  let out: string;
  try {
    out = execFileSync("claude", args, { cwd: repo, input: prompt, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER, SHELL: process.env.SHELL, LANG: process.env.LANG, TMPDIR: process.env.TMPDIR } });
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    console.log(`exit ${err.status}\nstdout: ${err.stdout}\nstderr: ${err.stderr}`);
    process.exitCode = 1;
    out = "";
  }
  if (out) {
    const parsed = JSON.parse(out) as { result?: string; permission_denials?: unknown };
    console.log(`result:\n${parsed.result}`);
    console.log(`permission_denials: ${JSON.stringify(parsed.permission_denials ?? null)}`);
  }
  if (!mode.startsWith("home")) console.log(`permission canary file created: ${existsSync(join(repo, "canary-perm"))}`);
  const fired = existsSync(markers) ? execFileSync("ls", [markers], { encoding: "utf8" }).trim() : "";
  console.log(`hook markers: ${fired ? fired.split("\n").join(", ") : "(none)"}`);
  if (mode.startsWith("home")) console.log(`canary content was: ${readFileSync(join(homedir(), ".atrium-spike-canary"), "utf8").trim()}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
