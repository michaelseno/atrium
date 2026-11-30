# Atrium roadmap and tracker

Last updated: 2026-11-30. This is the single place to track what is left. Update the checkboxes and the status line of each milestone as work lands, and link the PR next to the item.

Sources: [design](2026-11-28-atrium-design.md) (§5.13 milestones, §9 owner decisions), [workflow and expansion proposal](2026-11-28-atrium-workflow-and-expansion-proposal.md), [M1 smoke run](../qa/m1-smoke-run.md), and the review/QA notes from PR #1 and PR #2.

Legend: `[ ]` open · `[x]` done · **Owner** = needs an owner decision before work starts.

## Where we are

| Milestone | Status |
|---|---|
| M1 — Claude-only SDLC pilot | Built and merged (PR #1). **Success test still open:** the supervised RCP smoke run. |
| M1.5 — UI revamp, chat attachments, project memory, GitHub context | Done, merged (PR #2, `cf934a0`). Not in the original plan; added at the owner's request. |
| M2 — Codex and usage | Not started. |
| M3 — Polish and throughput | Partly started (Agents view shipped in PR #2). |
| Phase 2+ — Beyond SDLC | Not scoped. **Owner** picks the order. |

## M1 — close out (do this first)

The design's success bar: one real RCP feature goes from rough idea to an open PR, with the owner touching only refinement, escalations and final approval.

- [ ] Finish the in-progress RCP refinement task ("where we left off", A1.4c) now that the product owner can see GitHub and memory.
- [ ] Run the full supervised smoke run per [m1-smoke-run.md](../qa/m1-smoke-run.md) on a small, low-risk RCP change, and fill in its record.
- [ ] Confirm on the real CLI what tests could not:
  - [ ] a developer agent can write inside its own task worktree (the new sibling-worktree denies must not block it);
  - [ ] the product owner can read attached text, image and PDF files from the data folder;
  - [ ] `gh pr create` works under the restricted gh environment;
  - [ ] coordinator memory entries appear after lock and after the PR opens, and do not count toward the per-task cap.
- [ ] Record runs per completed task, review loops, waiting time and owner interruptions (proposal §3). These numbers decide which M3 optimisations are worth doing.

## M2 — Codex and usage

Goal: move load off the Claude Pro window, and get a second model reviewing the first one's work.

Before build:
- [ ] Re-verify current OpenAI and Anthropic terms for unattended CLI use on subscription plans (design §8).
- [ ] Install the Codex CLI and sign in with ChatGPT Plus.
- [ ] **Owner:** approve the role → runner/model assignments. Design default: builders, po, architect and uiux on Claude; reviewers, qa and quality-reviewer on Codex. Choose them from small representative trials, not a guess.

Build:
- [ ] `CodexCliRunner` (`codex exec --json`), with limit detection and pause/resume like the Claude runner.
- [ ] Assignment config per role (runner, auth mode, model/effort, usage pool, unavailable policy, config version), with optional project overrides. Record requested and observed model per run.
- [ ] Fallback policy: wait by default. Any cross-provider fallback is explicit, recorded, and keeps review independence. API billing is never enabled silently.
- [ ] Usage budgets tracked per usage pool, not per model. Soft daily/weekly budgets per runner, so automation leaves room for the owner's interactive use.
- [ ] Usage view in the dashboard: runs and usage per window and per pool, which runner is paused, and when it resumes.
- [ ] Add `architecture-reviewer` to the project roster and route API/schema/infra changes to it.

## M3 — Polish and throughput

From design §5.13:
- [x] Agents view (shipped in PR #2).
- [ ] Branch diff view on Task detail and the approval card: what changed, file by file.
- [ ] `bug-investigator` role and routing when QA failures aren't obvious.
- [ ] Concurrency above 1 (the setting exists; needs per-runner and per-project limits and a test under load).

Workflow improvements to evaluate with smoke-run data (proposal §3):
- [ ] Route by size and impact: skip stages the input already settles, without dropping mandatory gates.
- [ ] Focused handoffs: give each role the relevant spec, design, files and findings, with links to the full records.
- [ ] Classify failures before retrying: product defect, test defect, environment, malformed result, usage limit.
- [ ] Resume at the smallest valid stage after a send-back, with clear invalidation of affected reviews.
- [ ] Forecast runs per task before dispatch, and show why a task waits and when it can run.

## Phase 2+ — Beyond SDLC

**Owner** decides the order. Each needs its own design and security review.

- [ ] **Demand discovery / idea validation:** evidence-backed opportunity assessment for ideas meant to earn money.
- [ ] **Market research:** sourced market and competitor reports.
- [ ] **Freelance lead prospecting and cold email:** qualified lead list and outreach drafts. Drafting is not approval to send; sending needs explicit owner approval each time.
- [ ] **Content preparation:** reviewed copy and assets; publishing needs explicit approval.
- [ ] **Mobile access:** review and approve from the phone. Decide first between private remote access to the Mac and a hosted control service that holds approvals while the Mac sleeps. New security boundary; the loopback API must not simply be exposed.
- [ ] **GitHub Issues link/sync:** link a task to an existing issue (allowed now), and later optional sync (design §5.7, §5.15).
- [ ] Generalise the engine only as far as the second real workflow proves necessary (no general workflow language up front).

## Follow-ups and tech debt

From PR #2 reviews and QA. Small items; pick up alongside the milestones above.

Security and safety:
- [ ] Use a fine-grained read-only `GH_TOKEN` for Atrium's GitHub reads instead of the owner's full `gh` login (ADR-002 notes that code run by tests can reach the keychain login).
- [ ] Worktrees created by another task while a run is in progress are not in that run's deny list (ADR-002). Close the gap, e.g. move worktrees out of the data folder so one `<data>/**` rule covers everything.
- [ ] Trusted-author check for issue/PR bodies is approximate (gh has no author association for the issue author). Revisit when gh exposes it, or use the GitHub API.
- [ ] Brace globs with commas in a project's `deniedPaths` (e.g. `src/{a,b}/**`) may be split by the CLI's comma-separated rule list.
- [ ] Optional per-task total size cap for attachments.
- [ ] `npm audit`: 2 moderate advisories to review.

Product and UX:
- [ ] After an Atrium restart, an open tab fails to send with "missing or invalid control token". Show "Atrium was restarted, reload to continue" and keep the typed message.
- [ ] Upload progress percentage for attachments (currently "Uploading…").
- [ ] Refresh button on GitHub status: start the 30 s cooldown after a successful refresh, not only after a 429.
- [ ] Memory view: the Markdown renderer has no links, tables or blockquotes.
- [ ] Attachments in the first "New idea" box (currently only in the refinement chat).

Testing:
- [ ] End-to-end lifecycle test for attachments (upload → send → agent prompt → download).
- [ ] Component tests for `ProjectMemoryPanel` and `GitHubStatusLine` (only API client tests today).
- [ ] Automated accessibility scan (axe) in both themes as part of the web tests.

Housekeeping:
- [ ] **Owner:** move the Atrium repo (and possibly RCP) out of iCloud-synced `~/Documents`, e.g. to `~/Developer/atrium`. iCloud conflict copies already broke startup once.
- [ ] Remove the leftover agent worktrees in `.claude/worktrees/` (15) and stale local branches.
