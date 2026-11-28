# M1 smoke run: release-confidence-platform (RCP)

Status: **not run yet.** This is the checklist and record template for Task 16 Step 3, the first real run of Atrium on a real project. The owner must be present for the whole run (ADR-002: the first real-project run is supervised). The synthetic e2e (`tests/e2e/`) must be green first.

## 0. Preconditions

- [ ] `npm test && npm run typecheck` green on the branch being run (record the SHA: `________`).
- [ ] Node 22.12+ (`node -v`), `claude --version` (record: `________`), `gh auth status` logged in (read access to the RCP repo).
- [ ] The RCP checkout is clean and on its default branch. Record its state so you can prove it was not touched:
  ```sh
  cd ~/Documents/Development/2026_fortfolio_projects/release-confidence-platform
  git rev-parse HEAD; git rev-parse --abbrev-ref HEAD; git status --porcelain; shasum .git/config
  ```
  HEAD `________` branch `________` status `(empty)` config sha `________`
- [ ] Inspect RCP's tracked Claude Code config before the run: `git ls-files .claude .mcp.json` and read every file listed (in particular `.claude/settings.json`: `hooks`, `permissions.allow`, `env`, `apiKeyHelper`). Atrium loads none of them into agent runs (ADR-001 spike 2) and agents cannot change them (always denied), but the worktree contains them and the owner's own interactive Claude sessions in RCP do load them. Record anything unexpected: `________`.
- [ ] `touch /tmp/atrium-smoke-start` (the reference time for the `~/.claude` check in §3.4).
- [ ] Usage: note the current Claude plan usage (5-hour window and weekly) before you start: `________`.
- [ ] Choose a **small, real, low-risk** improvement (owner's choice): `________________________________`.

## 1. Start Atrium and register RCP

From the Atrium repo root:

```sh
npm install
npm run build:web
npm run atrium -- project add ~/Documents/Development/2026_fortfolio_projects/release-confidence-platform \
  --setup "uv sync --extra dev" --test "uv run --frozen pytest -q" --lint "uv run --frozen ruff check ." \
  --deny ".local-configs/**,infra/**/*.tfstate*"
npm run atrium -- project list     # expect github_repo=<owner>/release-confidence-platform branch=<default>
npm start                          # serves http://127.0.0.1:4317
```

`--frozen` on test and lint is required: RCP tracks `uv.lock`, and a plain `uv run` may rewrite it. A rewritten lockfile would leave the worktree dirty, which fails verification (approval is bound to a clean worktree, I2).

Open http://127.0.0.1:4317 in the browser and create the task from the New idea page. The task worktree is created, and the setup command (`uv sync --extra dev`) runs, with the **first refinement message**. If setup fails, refinement waits behind an "Engine error: a side effect failed" card. Fix the cause and answer **Retry** (re-runs setup), or **Cancel task**.

## 2. During the run: watch for

- Every agent run starts in `data/worktrees/<project>/<task>`, refinement included (the worktree is created with the first message; no agent ever runs in the RCP checkout).
- No change to the RCP checkout (HEAD, branch, working tree, `.git/config`) at any point.
- No push and no PR before you approve.
- The activity strip and `GET /api/agents/activity`: a waiting role shows its reason (`limit`, `budget:*`).

**Before you approve, read the full diff** of exactly the commit you are approving (the dialog has no diff view in M1). With the reviewed SHA from the approval card and the task branch:

```sh
cd data/worktrees/<project>/<task>
git rev-parse HEAD                       # must equal the card's reviewed commit
git status --porcelain                   # must be empty
git log --oneline origin/<default>..HEAD
git diff origin/<default>...HEAD         # read all of it, including tests and config
```

Also read the PR title and body on the approval card: that exact text is what gets published.

**Stop before approval** (send back or cancel) if anything looks wrong: an unexpected file outside the task's scope, a change under a denied path, a test or config weakened to pass, a prompt-injection attempt quoted in findings, or a command you did not expect.

## 3. Record

### 3.1 Runs per role

Fill from the task's timeline, or `sqlite3 data/atrium.db "SELECT j.role, j.mode, r.status, r.model_observed, r.cli_version FROM runs r JOIN jobs j ON j.id = r.job_id ORDER BY r.started_at"`.

| Role | Mode | Runs | Statuses (ok / limit / error / interrupted) | Model observed |
|---|---|---|---|---|
| po | refine | | | |
| architect | work / replan | | | |
| uiux | work | | | |
| dev-backend / dev-frontend | work | | | |
| design-reviewer / security-reviewer | work | | | |
| qa | work / final | | | |
| quality-reviewer | work | | | |
| coordinator | summarize_blocker / release_summary | | | |
| release-manager | work | | | |
| **Total** | | | | |

### 3.2 Usage windows

- 5-hour windows used (start and end usage readings): `________`
- Did any run hit a usage limit? When did it pause, and when did it resume? `________`
- Guardrail waits (`budget:task` / `budget:window` / `budget:week`) and whether the defaults (25 / 20 per task / 150 per week / 30 min) fit: `________`

### 3.3 Escalations

| # | Raised by (role / reason) | Card title | Warranted? (yes / no, why) | Answer given |
|---|---|---|---|---|
| 1 | | | | |

### 3.4 Global CLAUDE.md stayed excluded

- [ ] Every run's argv has `--setting-sources  --settings {"disableAllHooks":true}` (an empty sources value, ADR-001 spike 2), `--strict-mcp-config` and no `--bare`, and its cwd is the task worktree (never the RCP checkout). Check the process list during a run: `ps -axo args | grep -- '-p --output-format json'`.
- [ ] No run output mentions content that only exists in `~/.claude/CLAUDE.md` (for example the "HITL validation successful" phrase or the global SDLC agent names) unless the RCP repo's own instructions contain it.
- [ ] `~/.claude` and `~/.codex` unchanged by Atrium. Compare before and after: `find ~/.claude ~/.codex -newer /tmp/atrium-smoke-start -not -path '*/projects/*' -not -path '*/todos/*' -not -path '*/statsig/*'`. The CLI's own session files may change; a changed CLAUDE.md, settings.json or agents/ may not.

### 3.5 Owner checkout untouched

- [ ] After the run, the same four values as in §0 (HEAD, branch, empty status, `.git/config` sha). The only expected additions are the `feature/atrium-…` branch ref and the worktree registration under `.git/worktrees/`.

### 3.6 Outcome

- Commits on the task branch (`git log --oneline origin/<default>..<branch>`): `________`
- Final verification (test + lint) passed at SHA: `________` = the decision's `reviewed_sha`: `[ ]`
- Approved? `[ ]` (or sent back / cancelled, and why): `________`
- Resulting PR URL: `________`. Body ends with the Claude Code footer. Base is the default branch. No force push.
- Time from idea to PR: `________`

## 4. Follow-ups

Note anything to tune (guardrail values, role prompts, escalation quality, confinement gaps from ADR-002) here, with a link to the issue or task created for it.
