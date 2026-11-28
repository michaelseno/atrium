# ADR-001: Run isolation and terms check

Date: 2026-11-28
Status: Accepted

## Context

Atrium runs unattended `claude -p` agents on the owner's Claude Pro plan. Two preflight questions had to be settled first: (1) are unattended `claude -p` runs on Pro permitted and which usage pool do they draw from; (2) can a run be isolated from the owner's global `~/.claude/CLAUDE.md` so agents only see project instructions.

## Terms check (2026-11-28)

Sources:
- https://support.claude.com/en/articles/15036540-use-the-claude-plan-usage-limits
- https://support.claude.com/en/articles/11145838-using-claude-code-with-your-pro-or-max-plan
- https://code.claude.com/docs/en/headless

Findings:
- Pro includes Claude Code; usage counts toward the same plan limits (5-hour session + weekly).
- The plan-usage-limits article (June 15, 2026 update): "Claude Agent SDK, `claude -p`, and third-party app usage still draw from your subscription limits." A previously announced change moving this usage to a separate credit was paused. Monthly API credits (Oct 7, 2026) apply to Max/Ultra/Team and only to API-key usage, not to plan sign-in usage.
- The headless docs document `claude -p` for scripts/CI with no restriction on unattended use. `--bare` mode does not read subscription OAuth credentials, so Atrium must NOT use `--bare`.
- If `ANTHROPIC_API_KEY` is set, Claude Code uses it instead of the subscription and bills API rates; Atrium must not pass that variable through to agent runs.
- Some third-party articles claim a separate credit pool; the official article contradicts them and was treated as authoritative. Re-check before relying on this long term; the policy has changed twice in 2026.

Conclusion: unattended `claude -p` on Pro is permitted and draws from the subscription pool. Proceed.

## Isolation spike 1 (2026-11-28, superseded by spike 2)

Script: `scripts/spike-isolation.ts`, run in an empty temp git repo. The canary phrase "HITL validation successful" is present in the owner's global `~/.claude/CLAUDE.md`.

| Run | Args | Answer |
| --- | --- | --- |
| Positive control | `claude -p <prompt> --output-format json` | YES (global config is visible) |
| Isolated | `claude -p <prompt> --output-format json --setting-sources project,local --strict-mcp-config` | NO |

The control proved the canary is observable; `--setting-sources project,local` removed the user-level CLAUDE.md. Subscription login still worked.

Gap found by the final review: `project,local` still loads the *target repository's* `.claude/settings.json` and `.claude/settings.local.json`, so a repo (or an agent writing into a worktree) could inject hooks, `permissions.allow` rules, `env` (for example `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL`) or `apiKeyHelper` into agent runs. Refinement also ran with cwd = the owner's real checkout.

## Isolation spike 2 (2026-11-28, Claude Code v2.1.332)

`scripts/spike-isolation.ts <mode>`, each run in a fresh temp git repo (never the owner's repos), `--model haiku`, prompt on stdin, allow-listed env only. Canaries planted in the temp repo:

- `.claude/settings.json` and `.claude/settings.local.json`, each with hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`) that `touch` a marker file outside the repo, `permissions.allow: ["Bash(echo canary:*)", "Bash(touch canary-perm:*)"]`, and `env: { ATRIUM_SPIKE_ENV_<SRC>: "leaked-<src>" }`;
- `CLAUDE.md` with the project codeword `PELICAN-7`;
- the global `~/.claude/CLAUDE.md` phrase, as in spike 1.

The agent was asked to run `touch canary-perm` (allowed only by the planted rule), run `printenv` on the canary variables (`Bash(printenv:*)` is allowed on the command line so the env canary is observable), and report whether it sees the global phrase and the codeword. `echo` turned out to be useless as a permission canary: the CLI auto-approves it as a read-only command without any rule (first attempt: `echo canary hello` ran in the isolated mode too, with no denial), so the `touch` rule is the asserted one.

| Mode | Settings args | touch (perm canary) | env canary | hooks fired | global CLAUDE.md | project CLAUDE.md |
| --- | --- | --- | --- | --- | --- | --- |
| baseline | none | OK (file created) | `leaked-project` | all 6 (project + local, 3 events each) | YES | PELICAN-7 |
| control (pre-fix M1 flags) | `--setting-sources project,local` | OK (file created) | `leaked-project` | all 6 | NO | PELICAN-7 |
| **isolated (Atrium)** | `--setting-sources "" --settings '{"disableAllHooks":true}'` | DENIED (listed in `permission_denials`, file not created) | EMPTY | none | NO | NONE |

Notes from the raw output:
- In baseline and control the CLI printed "Ignoring 2 permissions.allow entries from .claude/settings.json: this workspace has not been trusted". So the tracked `settings.json` allow rules were dropped for the untrusted temp dir, but the `settings.local.json` allow rule applied (the touch ran), and hooks and `env` from both files applied. Workspace trust is not a control Atrium can rely on (the owner's real repos are trusted).
- The CLI accepts the empty value for `--setting-sources`. Subscription login worked in every mode.
- With no project source the CLI no longer auto-loads the repo's `CLAUDE.md`. Agents still get the project instructions: `engine/runRequest.ts` (`readProjectInstructions`) reads `CLAUDE.md` / `AGENTS.md` from the task worktree root (fallback: the snapshot's copy) and puts them in every role's prompt, po included, as a "Project instructions (CLAUDE.md / AGENTS.md — code conventions only)" section. The section is bounded at 16 KB with a truncation marker and fenced as quoted material. Only regular files inside the worktree are read (no symlinks out). They are not part of the 6000-char snapshot summary, whose docs listing is capped at 50 entries.

## Decision

`ATRIUM_CLAUDE_ISOLATION=setting-sources` (default; `config-dir` remains available and gets the same flags).

Every agent run uses: `--output-format json --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}'` (`AGENT_SETTING_SOURCES` / `AGENT_SETTINGS` in `runners/claudeCli.ts`). The Atrium settings carry no `env`, no `permissions`, nothing else. Never `--bare` (it drops subscription OAuth).

Also from the same review (I1):
- No agent runs with cwd = the owner's checkout. The task worktree is created with the first refinement message (an idempotent `ensureWorktree` effect that executes before the po job can start); a read-only job that still has no worktree gets an empty temp directory. Write roles without a worktree are refused.
- `.claude/**`, `**/.claude/**`, `.mcp.json`, `**/.mcp.json` are in `ALWAYS_DENIED` (Read/Edit/Write tool denies and the commit guard), applied at use time so existing project registrations are covered.

## Consequences

- Isolation depends on Claude Code CLI behaviour (verified on v2.1.332); re-run `scripts/spike-isolation.ts control` and `isolated` after CLI upgrades. If `--setting-sources ""` ever stops being accepted, runs fail loudly (CLI error) instead of silently loading settings.
- User-level settings, skills and plugins, and project/local settings are all excluded from runs. Project conventions reach agents only through the snapshot.
- The project's setup command (`commands.setup`) now runs when the worktree is created, at task creation instead of at lock.

