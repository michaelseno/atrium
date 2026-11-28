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

## Isolation spike

Script: `scripts/spike-isolation.ts`, run in an empty temp git repo. The canary phrase "HITL validation successful" is present in the owner's global `~/.claude/CLAUDE.md`.

| Run | Args | Answer |
| --- | --- | --- |
| Positive control | `claude -p <prompt> --output-format json` | YES (global config is visible) |
| Isolated | `claude -p <prompt> --output-format json --setting-sources project,local --strict-mcp-config` | NO |

The control proves the canary is observable; the isolated run shows `--setting-sources project,local` removes the user-level CLAUDE.md. Subscription login still worked in the isolated run.

## Decision

`ATRIUM_CLAUDE_ISOLATION=setting-sources` (the other allowed value, `config-dir`, is not needed).

Every agent run uses these args: `--output-format json --setting-sources project,local --strict-mcp-config`. No separate `CLAUDE_CONFIG_DIR` login is required.

## Consequences

- Isolation depends on Claude Code CLI behaviour (verified on v2.1.332); re-run the spike after CLI upgrades.
- User-level settings, skills and plugins are also excluded from runs.
