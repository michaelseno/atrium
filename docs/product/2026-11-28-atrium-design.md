# Atrium — Design (Phase 1: SDLC)

Date: 2026-11-28
Status: Approved by owner 2026-11-28; reconciled 2026-11-28 (see §9)
Name: Atrium (repo: github.com/michaelseno/atrium, local: ~/Documents/Claude/atrium)

Items marked **[call]** were proposed by Claude, not decided by the owner. Review those first.

---

## 1. Intent and why

The owner runs several solo projects (current focus: RCP; 3–4 more in backlog) and wants to act only as the human in the loop. They bring a rough idea. Agents refine it with them until requirements are locked, then plan, design, build, review and test it autonomously. The owner is pulled in only for:

1. Requirement refinement (before lock).
2. Decisions the agents genuinely cannot make, presented as a summary with options and a recommendation.
3. Final approval before release.

A local web dashboard shows what every agent is doing, what is blocked, and what waits on the owner.

Later phases reuse the same engine for non-dev work: demand discovery for ideas meant to be monetised, and lead prospecting plus cold email for freelance fullstack work. Phase 1 is SDLC only, but nothing in Phase 1 should assume "agents only write code".

## 2. Goals, non-goals, anti-goals

**Goals (Phase 1)**
- Project-agnostic: any local git repo can be registered. The dashboard holds no project-specific logic.
- One idea becomes one **task**. Agents break it into small **subtasks** with dependencies, and each subtask goes through build → review → QA.
- Full SDLC roster, with dedicated reviewers for **design, security and QA**.
- Agents hand off and ask each other questions without involving the owner.
- Every task keeps a full history: each agent run, its input, output, handoffs, findings, decisions, and timing.
- Runs within a Claude Pro + ChatGPT Plus subscription, and degrades gracefully when caps are hit.
- Scalable: concurrency, plan tier, and API use are configuration changes, not rewrites.

**Success for Phase 1:** one real RCP feature goes from rough idea to an open PR. The owner touches only refinement, any escalations, and the final approval. Every step is visible and traceable in the dashboard.

**Non-goals (Phase 1)**
- Demand discovery, marketing, lead generation, cold email (Phase 2+).
- Running anywhere other than the owner's Mac. No remote access or mobile notifications.
- Multi-user support, auth, or hosting.
- Automatic merging to main.
- GitHub Issues sync. Possibly later; see §5.7.

**Anti-goals: a failure even if it "works"**
- The owner is asked about things the agents could have decided. The inbox becomes noise.
- Agents silently loop and burn the weekly cap on review ping-pong.
- An unattended agent damages a project: pushes, force-pushes, deletes files outside its scope, or touches the owner's global `~/.claude` config.
- History is lost or unreadable, so the owner can't reconstruct why something was built the way it was.
- The system locks the owner into one vendor's tooling.

## 3. Constraints

- **Mac only, local.** Server bound to `127.0.0.1`.
- **Subscriptions, not API.** Claude Pro (~$20/mo) and ChatGPT Plus. Both have rolling ~5-hour windows plus weekly caps, and neither publishes exact numbers.
  - Current understanding (Nov 2026, secondary sources): headless `claude -p` on a subscription draws from normal plan limits. A June 2026 change that would have moved headless usage to a separate credit was paused. **Re-verify on Anthropic's help center before build.**
  - Codex CLI is included in Plus and shares the plan's usage pool. `codex exec --json` reports usage per turn.
  - Forum reports describe abrupt, poorly signalled limit hits on Codex, so limit handling must be defensive.
- **Codex CLI is not installed** on the Mac yet (`claude` 2.1.332, `node` 22, and `gh` are).
- **Agents are project-level, not global.** Agent definitions live inside this repo. The owner's `~/.claude/agents` and `~/.claude/CLAUDE.md` are not modified or relied on at runtime.
- The owner's operating model applies to the agents' work in target projects: a branch per task, QA sign-off, then the owner's final approval before push/PR.

## 4. Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | **Local orchestrator service that runs the CLIs.** Node service plus web UI plus SQLite. Each agent step is a separate `claude -p` or `codex exec` run, driven by a deterministic stage machine. | Owner builds and maintains the scheduler and handoff logic. Full control over limits, history, and mixing vendors. | **Chosen by owner** |
| B | One long-running Claude Code session as manager, using subagents; hooks feed a dashboard. | Fastest to build. Subagents can't talk to each other, the manager's context fills up, Codex is awkward, and the manager burns cap while idle. | Rejected |
| C | Agent framework (Claude Agent SDK, CrewAI, LangGraph). | Built around API keys, which conflicts with subscription-only. | Rejected for now; revisit when API is added |

## 5. Design

### 5.1 Concepts

- **Project**: a registered local git repo (path, name, default branch, optional per-project settings).
- **Task**: one idea. It has a stage, a branch, and a set of subtasks.
- **Subtask**: a small, independently reviewable unit (target: one dev-agent run, roughly one focused change). Subtasks have dependencies and their own stage.
- **Run**: one invocation of one agent on a runner. It records input, output, status, duration, and reported usage.
- **Message**: a handoff, question, answer, or finding between agents, attached to a task or subtask.
- **Decision**: an item in the owner's inbox: an escalation, or the final approval.

### 5.2 Task lifecycle

```
Idea ──► Refining ──► Locked ──► Planning ──► Building ──► Final review ──► Awaiting approval ──► PR opened
            ▲  (owner + po)    (owner)    (architect,     (per subtask      (all subtasks           (owner)          (release-manager)
            └── back-and-forth              uiux)          loop below)       done; QA on whole)
```

1. **Refining.** The `po` agent turns the idea into a spec through Q&A with the owner in the dashboard. It also writes the acceptance criteria.
2. **Locked.** The owner explicitly locks the requirements. This is the last owner touchpoint before final approval, barring escalations.
3. **Planning.** `architect` writes the technical design and the **subtask breakdown** (ordered, with dependencies and acceptance criteria per subtask). For user-facing work, `uiux` writes the UI spec. **[call]** No owner approval of the plan; the owner said agents own planning. If the architect hits a genuine product question, it escalates.
4. **Building.** Per subtask, in dependency order:
   `dev-backend` / `dev-frontend` → reviewers → `qa` → done.
   - **Reviewers:** `design-reviewer` when the subtask touches UI; `security-reviewer` when it touches the triggers in the owner's Review Board Policy (auth, secrets, endpoints, data, integrations, and so on); `qa` always. **[call]** Reviewers are triggered by subtask tags the architect assigns, not run on every subtask, to save cap.
   - Findings go back to the same dev agent. **[call]** After **3** failed review/QA loops on one subtask, it escalates instead of looping.
5. **Final review.** `qa` validates the whole task against the locked acceptance criteria. `quality-reviewer` checks the completion claim.
6. **Awaiting approval.** The coordinator writes a release-readiness summary to the inbox. The owner approves or sends it back with notes (which re-enters Building on the same branch).
7. **PR opened.** `release-manager` pushes the branch and opens the PR. The owner merges; agents never merge.

### 5.3 Agent roster (project-level)

Stored in this repo as `agents/<role>.md`. They're built from the owner's global agents, using `agency-agents` as reference material, then trimmed for unattended use.

| Role | Based on | Notes |
|---|---|---|
| coordinator | owner's `scrum-master` | **New behaviour:** the only agent that writes to the owner. It turns escalations into decision cards. |
| po | global `po` | Interactive refinement; acceptance criteria |
| architect | global `architect` | Design plus subtask breakdown and reviewer tags |
| uiux | global `uiux` | UI spec for user-facing tasks |
| dev-backend, dev-frontend | global dev agents | Only roles with write access to code |
| design-reviewer | **new** (reference: agency `design-ui-finish-gate-reviewer`, `design-ux-architect`) | Checks UI against the uiux spec, accessibility, and consistency |
| security-reviewer | global `security-reviewer` | |
| qa | global `qa` | Runs tests; gives sign-off |
| quality-reviewer | global `quality-reviewer` | Final completion check only |
| bug-investigator | global `bug-investigator` | Used when QA failures aren't obvious |
| release-manager | global `release-manager` | Runs only after owner approval |

Rules for every definition:
- An explicit **tool allowlist** per role. Reviewers and the coordinator are read-only. No agent may push, merge, or touch files outside the task's worktree.
- A short persona, not a long one. Agency-style personality padding is removed to save tokens.
- Every run ends with a structured result (see §5.5).
- Prompts are versioned in git. Each run records the prompt version it used.

### 5.4 Runners and scaling

- A `Runner` interface: `run(agentDef, input, workdir) → result | limit_hit | error`.
- Phase 1 implementations: `ClaudeCliRunner` (`claude -p`, JSON output, per-role allowed tools) and `CodexCliRunner` (`codex exec --json`).
- Later: `AnthropicApiRunner` and `OpenAiApiRunner`, added as new classes with no changes elsewhere.
- **Role → runner mapping is configuration.** **[call]** Default: builders, po, architect, and uiux on Claude; reviewers, qa, and quality-reviewer on Codex. A different model reviewing catches different mistakes and moves load off the Claude cap. Each role may list a fallback runner.
- **Concurrency is a setting.** Default **1** active run globally. Raising it, per runner or per project, is the scaling lever when plans are upgraded.

### 5.5 Agent communication and escalation

- Agents don't run simultaneously in Phase 1. "Talking to each other" means writing **messages** that the scheduler routes:
  - **Handoff:** a run finishes and its result names the next step. The stage machine decides who runs next; agents can't skip stages.
  - **Question to another role:** for example, dev asks architect. The scheduler runs the target agent with the question and its context, posts the answer, then resumes the asker with the answer.
  - **Findings:** reviewers post structured findings, and the dev agent receives them on its next run.
- **Result contract** (every run): `status` ∈ {`done`, `changes_requested`, `question`, `blocked`}, plus a summary, artifacts touched, findings or question, and confidence. Output that doesn't parse counts as a failed run, retried once.
- **Escalation:** `blocked`, an agent-to-agent question that stays unresolved after one exchange, or the 3-loop cap → the coordinator writes a **decision card** with context, options, trade-offs, and a recommendation. The task pauses; the rest of the queue keeps going. The owner's answer is posted as a message, and the blocked agent resumes.

### 5.6 Usage-limit handling

- Detect limit errors from each CLI. Mark that runner `paused_until` (the reset time if the CLI reports it, otherwise exponential backoff probing).
- When paused: use the role's fallback runner if configured; otherwise the run waits in the queue. Nothing fails mid-task because of a limit.
- Record reported usage per run. The dashboard shows runs and usage per window, which runner is paused, and when it resumes.
- **[call]** A configurable daily or weekly soft budget per runner, so automation doesn't consume everything the owner wants for interactive use.

### 5.7 History and storage

- **SQLite in the dashboard repo's data folder is the source of truth** **[call]**: projects, tasks, subtasks, runs (with full transcript or output), messages, decisions, and an append-only event log.
- **In the target project:** specs, designs, and the subtask plan are written to that project's `docs/` (owner's conventions: `docs/product/`, `docs/architecture/`, `docs/uiux/`, `docs/qa/`). Code goes on the task branch. That keeps "the work lives in the project".
- **GitHub Issues:** deferred by the owner ("decide along the way"). The design keeps this open: the event log is complete enough that a later one-way sync (task → issue, subtasks → checklist, decisions → comments) can be added without schema changes.

### 5.8 Git safety

- Each task gets a branch (`feature/…`, `bugfix/…`) in its own **git worktree** **[call]**, so agents never touch the owner's working copy while they edit the same repo.
- Agents commit locally. Only `release-manager` pushes, and only after the owner's approval. No force-push, no merge, no history rewrite.

### 5.9 Dashboard UI

Local web app with these views:
- **Inbox:** decision cards and final approvals, newest first. This is the owner's main screen.
- **Projects:** registered repos and their active tasks. Add or remove a project.
- **Task board:** tasks by stage across all projects.
- **Task detail:** spec, design, subtask graph and states, a full timeline (runs, messages, findings, decisions), each run's output, and the branch diff.
- **Refinement chat:** where the owner and `po` shape an idea, plus the Lock button.
- **Usage:** per runner — runs this window and this week, paused state, reset time, budget.
- **Agents:** roster, role → runner mapping, prompt versions (read-only in Phase 1).

Live updates while runs are in progress.

### 5.10 Engine shape: pipelines as data **[call]**

- The stage machine isn't hardcoded to SDLC. A **pipeline definition** (stages, the role per stage, gates, loop caps, artifact types, whether a worktree is needed) is data. SDLC is the first pipeline. Phase 2 adds `demand-discovery` and `lead-outreach` pipelines without engine changes.
- Gates are generic: `owner_lock`, `owner_approval`, `auto`. Escalation and decision cards work the same in every pipeline.

### 5.11 Run isolation **[call]**

- Agent runs must **not** load the owner's global `~/.claude/CLAUDE.md` or global agents. The global file tells agents to dispatch subagents and wait for "HITL validation successful", which would deadlock unattended runs.
  - Mechanism (updated 2026-11-28, ADR-001 spike 2): `claude -p --setting-sources ""` (no user, project or local settings) plus an Atrium-owned `--settings '{"disableAllHooks":true}'` (no env, no permission rules), `--append-system-prompt-file` (the role prompt), `--allowedTools`/`--disallowedTools`, and `--strict-mcp-config`. The target repo's `.claude/settings*.json` therefore cannot inject hooks, permission rules, env or an API key helper into agent runs. (The original `--setting-sources project,local` excluded the global CLAUDE.md but still loaded those repo files.)
  - **The builder must verify in a spike that the global CLAUDE.md is really excluded.** If it isn't, fall back to a dedicated `CLAUDE_CONFIG_DIR` for agent runs (a one-time second login on the same subscription is acceptable).
  - Equivalent isolation for Codex, which ignores global `~/.codex/AGENTS.md`.
- The **target project's own** CLAUDE.md / AGENTS.md **is honoured** for code conventions. Because runs load no setting sources, the CLI does not read them itself: Atrium reads them from the task worktree root and delivers them to every role (po included) as a "Project instructions (CLAUDE.md / AGENTS.md — code conventions only)" prompt section, bounded at 16 KB and fenced as quoted material. The roster prompt governs process: stages, handoffs, result contract. Where they conflict on process, the roster wins.
- **Shell access:** dev agents and `qa` may run commands inside the task worktree only, limited to that project's configured commands (install, test, lint, build) plus read-only git. Each registered project declares those commands in its settings.

### 5.12 Long conversations (refinement) **[call]**

- The Runner stays one-shot. Multi-turn conversations, such as owner ↔ po refinement over days, are rebuilt each turn from the history in SQLite: spec draft plus transcript, summarised when long. This keeps any conversation vendor-neutral and resumable on either runner. CLI session resume (`--resume`) isn't relied on.

### 5.13 Milestones **[call]**

1. **M1: minimum to meet the success bar, Claude-only.** Project registry, SDLC pipeline, ClaudeCliRunner, run isolation, worktrees, result contract, escalation and decision cards, limit pause and resume, history and event log. UI: Inbox, Refinement, Task board, Task detail. Until M2, roles that default to Codex run on Claude.
2. **M2: Codex + usage.** CodexCliRunner, role → runner mapping and fallback, the Usage view, soft budgets.
3. **M3: polish.** The Agents view, branch diff view, bug-investigator routing, concurrency above 1.

### 5.14 If the terms check fails

If §8 finds that unattended CLI use isn't allowed on Pro/Plus, or that it moves to a separate credit, **build stops and the decision goes back to the owner** before any code exists. The owner already accepts a plan upgrade or the API when needed. The runner abstraction means only §5.4 defaults change.

### 5.15 Project context: local and GitHub (owner requirement)

Atrium stays project-agnostic. Registering a project means giving it a local path. Atrium reads the GitHub remote from git, and the owner can override it. Before planning a task, and again before final review, Atrium builds a **context snapshot** from both sources:
- **Local:** current branch, uncommitted and untracked files, the project's CLAUDE.md/AGENTS.md, `docs/`, and the configured commands.
- **GitHub (read-only, via `gh`):** open and recent issues (including tracking or epic issues), open PRs, recent merged PRs, branches, and CI status, if any.
- **Divergence check:** run `git fetch`, then compare local and remote. If the base branch is behind the remote, or open work overlaps the task (an open issue or PR on the same area), warn the agents and put it on the task card.

Agents receive a summary of the snapshot, not raw dumps. GitHub access stays read-only, except that `release-manager` pushes and opens the PR after approval. **[call]** Agents don't create, edit, or close issues in Phase 1. Linking a task to an existing issue is allowed, and the PR body references it.

Note on §5.7: RCP already tracks its work in GitHub Issues (tracking issues per workstream). That makes a later "task ↔ issue" link or sync more valuable. It's still deferred, but the snapshot makes it a small addition.

### 5.16 Secrets and environment **[call]**

- Agent runs never get cloud credentials (for example AWS for RCP's infra) or the owner's `.env`/local config folders. Each project lists **denied paths**; RCP: `.local-configs/`, `.env*`, `.claude/settings.local.json`.
- No deploy or `infra` apply commands in Phase 1, for any project.

## 6. Decided by the owner

- Approach A: local service that runs the Claude and Codex CLIs.
- Phase 1 = SDLC only, on the Mac. Demand discovery and lead gen / cold email come later.
- Subscriptions only for now (Claude Pro, ChatGPT Plus). It must scale to bigger plans or the API later.
- Agents are project-level, built from the global agents plus `agency-agents` as reference.
- Dedicated design, security, and QA reviewers.
- Tasks are broken into smaller tasks, with full history per task. DB vs GitHub Issues to be decided along the way.
- Agents hand off and talk to each other. Blockers go to a summarising agent, which gives the owner options and waits for approval. Final approval is always the owner's.
- Stack: TypeScript (Node service, React UI, SQLite).

## 7. Left to the builder

- Web framework, ORM or query layer, and the live-update mechanism (SSE vs WebSocket).
- How agent definitions are passed to each CLI (system-prompt flags vs files), as long as nothing is written to global config.
- Exact limit-error detection per CLI, and the backoff values.
- Schema details, beyond keeping an append-only event log.
- UI layout and styling.

## 7a. First project: RCP (facts as of 2026-11-28)

- Local: `~/Documents/Development/2026_fortfolio_projects/release-confidence-platform`. GitHub: `michaelseno/release-confidence-platform`.
- Python 3.11, `uv`, pytest, and ruff. **Full test suite passes: 2394 passed, 2 skipped, ~48s.** That's good enough for QA sign-off as-is.
- It has its own CLAUDE.md and AGENTS.md (237 lines each) and an existing `docs/` structure (architecture, qa, product, uiux, bugs, release, …).
- The local copy is often on a work branch with uncommitted files. That's why worktrees (§5.8) matter.
- No open PRs. About 9 open tracking/work issues. No CI runs on GitHub, so local tests are the only gate.

## 8. Before build

- Re-verify current Anthropic and OpenAI terms for unattended CLI use on subscription plans.
- Install Codex CLI and sign in with ChatGPT Plus.

## 9. Reconciliation after the workflow & expansion review (owner-approved 2026-11-28)

Source: `docs/product/2026-11-28-atrium-workflow-and-expansion-proposal.md`. These supersede conflicting text above.

**M1 corrections (in scope now)**
- **Commits and pushes are engine-owned.** Agents edit files only. The engine commits after the commit guard. At release, `release-manager` writes the PR title and body, and the engine pushes and opens the PR. This supersedes the wording in §5.2 step 7.
- **Send-back goes through the architect.** An owner send-back or final-review failure goes to `architect` in replan mode. The architect **appends** subtasks (existing done subtasks stay done), and then building resumes on the same branch. This supersedes "re-enters Building" in §5.2 step 6.
- **Usage guardrails are in M1.** This covers the rolling-window run limits, the wait reason and until-time shown in the UI, and the agent activity strip. Soft budgets per runner remain M2. Default limits: 25 runs per 5 h window, **20 runs per task per window** (raised from 10, because one ~2-subtask task needs about 17 runs), 150 per week, 30 min per run.
- **Approval is bound to the reviewed revision.** The final-approval decision records the commit SHA that passed final verification. Release refuses unless the task branch HEAD equals that SHA and the worktree is clean. A send-back invalidates it.
- **Execution confinement.** Agent runs and project commands get an allow-listed environment only: `PATH, HOME, LANG, TMPDIR, USER, SHELL`, plus variables a project explicitly declares. There is no network sandbox in M1. That residual risk is documented in ADR-002, and it is why the first real-project run is supervised.
- **Local API protection.** The server binds to loopback and validates `Host` and `Origin`. Every mutating request requires a per-launch control token. The intended UI and SSE keep working.
- **Provenance.** Each run records the requested model, the observed model (where reported), the Claude CLI version, and the assignment-policy version.
- **Registration** is CLI-only in M1. The Projects view lists registered projects (read-only).
- **HITL.** For tasks Atrium runs, the dashboard **Approve** action on the final-approval card *is* the owner's HITL validation for that task's PR. Building Atrium itself keeps the "HITL validation successful" phrase gate.
- **[call] items** in this document are accepted by the owner as written, except where this section changes them.

**Qualified claims**
- §5.10: pipelines-as-data is the goal. The engine's side effects (worktrees, commits, PRs) are SDLC-specific today. The first non-SDLC workflow will test the "no engine changes" claim, and may require a capability layer.

**Deferred (not M1)**
- **M2:** Codex runner; static role, model and effort assignments with usage pools and explicit fallback policies (default: wait; never silently switch provider, model, or enable API billing); an `architecture-reviewer` role triggered by an `architecture` tag for contract, schema, and infra changes.
- **Later:** routing by size and impact; effort forecasting; evidence reuse; failure classification for environment vs. product defects; logical split of the control service and execution worker; secure mobile approvals bound to revision, task generation, and decision id; the first non-SDLC workflow; higher concurrency.
