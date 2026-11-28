# ADR-002: Execution confinement in M1

Date: 2026-11-28
Status: Accepted (owner amendment, design §9 "Execution confinement")

## Context

Atrium runs unattended `claude -p` agents and the project's own setup/test/lint commands on the owner's machine, as the owner's OS user, against the owner's real repositories. Agents read untrusted content (code, docs, issue and PR text) and write code that Atrium then executes through the project's test command. M1 has no container or OS sandbox. This ADR states which controls are in place, what they do not cover, and the operating rule that follows.

## Decision: what is confined

| Control | Where | What it enforces |
|---|---|---|
| Tool allow-lists per role | `agents/*.md` frontmatter, `agents/loader.ts` `resolveTools` | Each role gets only its listed tools. `Bash` is allowed only as the owner-configured project commands (`Bash(<test>:*)`, `Bash(<lint>:*)`, `Bash(<setup>:*)`); unknown placeholders are dropped, never passed through. |
| Read-only enforcement | `resolveTools` | Roles with `access: read_only` have write tools stripped from the allow-list **and** `Edit`, `Write`, `MultiEdit`, `NotebookEdit` added to `--disallowedTools`. |
| Always-disallowed | `resolveTools` | `git push`, `git commit`, `git reset`, `git checkout`, `gh`, `WebFetch` for every role. |
| Credential files under HOME | `resolveTools` `HOME_DENIED` (I3) | `Read`/`Edit`/`Write` denied for `~/.ssh/**`, `~/.aws/**`, `~/.config/gh/**`, `~/.gnupg/**`, `~/.netrc`, `~/.docker/config.json`, `~/.kube/**`, `~/.claude/**`, `~/.codex/**`, `~/.npmrc`, `~/.git-credentials`, `~/.config/git/credentials`, for every role. Spike (ADR-001 spike 2, `home` / `home-control`): with `Read(~/.atrium-spike-canary)` denied, `Read` and `Grep` on the canary were both denied (`permission_denials`); without the rule both returned its content, so the `~/` syntax is what blocks it. A Bash `cat` of the file was denied in both runs (the CLI only auto-allows read-only commands inside the working directory, and Bash was not allowed). |
| Denied paths | project `deniedPaths` + `ALWAYS_DENIED` (`.env*`, `**/.env*`, `.claude/**`, `**/.claude/**`, `.mcp.json`, `**/.mcp.json`), merged at use time (`deniedGlobs`) | Passed as `Read(<glob>)`, `Edit(<glob>)`, `Write(<glob>)` disallow rules, and enforced again by the commit guard. Agents cannot plant Claude Code settings, hooks or MCP servers in the branch. |
| Environment allow-list | `runners/env.ts` `buildChildEnv`, used by `ClaudeCliRunner`, the project commands in `git/worktree.ts`, and local engine git | Children get only `PATH, HOME, LANG, TMPDIR, USER, SHELL` plus names the project declares. `ANTHROPIC_API_KEY` and `CLAUDE_CONFIG_DIR` are never passed, even if declared. Cloud credentials, `GH_TOKEN` and the like never reach agents or project commands. Only network git (fetch, push) and the engine's own `gh` calls use the owner's full environment. |
| No Claude settings files loaded | `ClaudeCliRunner` (ADR-001, spike 2) | `--setting-sources "" --settings '{"disableAllHooks":true}' --strict-mcp-config`: neither `~/.claude` (CLAUDE.md, agents, skills, MCP) nor the target repo's `.claude/settings*.json` (hooks, `permissions.allow`, `env`, `apiKeyHelper`) reach a run. Spike-verified with hook, allow-rule and env canaries. Never `--bare`. |
| Engine git with hooks disabled | `git/git.ts` (`-c core.hooksPath=/dev/null`, ruling R10) | No repo hook or tracked `core.hooksPath` (for example `.husky/`) runs when the engine commits or pushes. |
| Per-task worktree | `git/worktree.ts` `createTaskWorktree` | Agents work in `<data>/worktrees/<project>/<task>` on a `feature/atrium-…` branch. The owner's repository gains the branch ref and the worktree registration, and its remote-tracking refs are fetched. Its checkout (HEAD, index, working tree) is never touched, and no agent ever runs there: the worktree is created with the first refinement message, and a read-only job without a worktree gets an empty temp dir. (e2e asserts both.) |
| Commit guard | `guardedCommit` | Before every engine commit: denied-path changes are reverted and reported as a blocker finding. Renames and copies are judged by both paths, unstaged `mv` of a denied file is caught by blob hash, and symlinks (including through parent directories, or dangling) that resolve outside the worktree are blocked. Matching is case-insensitive. |
| Engine-owned commit, push and PR | `engine/sideEffects.ts`, `release/release.ts` | Agents only edit files. The engine commits, and only after owner approval does it run a plain (never force) push of exactly the task branch and `gh pr create`. `release.ts` is the only code that writes to GitHub. |
| Approval bound to the reviewed SHA | `verified_sha` → `decisions.reviewed_sha`; `openPullRequest` | The SHA is HEAD as recorded *before* verification ran (I2): verification (final and per subtask) requires a clean worktree before it starts, and fails if the project commands moved HEAD or left the worktree dirty, so agent-written code that runs during verification cannot change what gets approved. Release refuses unless branch HEAD equals that SHA and `git status --porcelain` is empty, and pushes exactly that SHA (`<sha>:refs/heads/<branch>`). A send-back invalidates the approval. (e2e: "stale approval is rejected after the branch HEAD moves".) |
| Local API protection | `api/guard.ts` | Loopback bind only. `Host` must be `127.0.0.1:<port>` or `localhost:<port>` on every request, SSE included. Mutations need a matching `Origin` and the per-launch control token from the served HTML page. No CORS. |
| Single-instance lock | `startup.ts` `acquireLock` | `<data>/atrium.lock` (atomic link, pid + nonce) stops two servers from driving the same database and worktrees. |

## What is NOT confined

- **No network sandbox.** Nothing restricts egress for agent processes or project commands. `WebFetch` and `gh` are disallowed as tools, but the agent CLI itself talks to Anthropic, and any code that runs (below) can open connections.
- **Project commands execute agent-written code.** The test, lint and setup commands (for example `uv run pytest -q`) run whatever code and test files the dev agent wrote, as the owner's user, with the allow-listed environment. That includes runs by "read-only" roles (`qa`, `security-reviewer`), because read-only is enforced at the tool level, not the OS level. Allowed Bash patterns are prefix matches, so extra arguments to those commands (for example a pytest `-p` plugin) are allowed too.
- **Files are not confined.** The environment allow-list removes credentials from the environment only. `HOME` is passed, so code run by the project commands can read file-based credentials (`~/.config/gh/hosts.yml`, `~/.aws/`, `~/.ssh/`) and write anywhere the owner can. The agent's `Read`/`Grep`/`Glob` tools are not limited to the worktree either: deny rules cover the project's denied globs and the listed HOME credential files only, so any other file the owner can read (for example a token in a custom dotfile, or another repository) remains readable by agents. This is a deny-list, not confinement.
- **Git config-driven commands.** Hooks are disabled, but other config can run commands when the engine runs git: `core.fsmonitor`, filter and diff drivers (`filter.<x>.clean`, `.gitattributes` with a configured driver), `core.sshCommand`, credential helpers. The worktree shares the owner repository's `.git/config`. Agent file tools cannot reach it through the commit path, but code run by a project command could write to it.
- **Lock false positive on pid reuse.** If Atrium crashes and an unrelated process later gets the same pid, the stale lock is treated as live and the start is refused. Removing `atrium.lock` by hand is then safe after checking `ps` (fail-safe direction: it refuses, it never runs twice).

## Consequences

- **The first real-project run is supervised.** The owner watches the RCP smoke run (`docs/qa/m1-smoke-run.md`): reads the diffs before approving, checks that the owner checkout and the repository's `.git/config` are unchanged, and stops at the approval gate if anything looks wrong. Unattended runs on further projects wait until that run has been reviewed.
- Register only repositories whose test commands you would run yourself, and keep secrets out of the worktree's reach (denied paths cover the repo, not `HOME`).
- Recommended future mitigations, roughly in order of value:
  1. Run agents and project commands in an OS sandbox or container (macOS `sandbox-exec` profile, or a dev container) with the worktree as the only writable mount and a throwaway `HOME`.
  2. A network egress allow-list (Anthropic API, package indexes only) for those processes.
  3. Engine git with `-c core.fsmonitor=false` and a scrubbed config (`GIT_CONFIG_NOSYSTEM`, no global config, explicit `filter`/`diff` overrides) for every local operation.
  4. A worktree-scoped `Read` deny for everything outside the worktree once the CLI supports it reliably.
  5. Process-start-time in the lockfile to remove the pid-reuse false positive.
