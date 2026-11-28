# Atrium: workflow improvements and expansion proposal

Date: 2026-11-28 (Asia/Hong_Kong)
Status: Draft for Claude and owner review; not approved for implementation
Scope: Documentation only. No code, configuration, dependencies, infrastructure, or release changes are authorized by this draft.

## 1. Purpose and status of decisions

Atrium's long-term vision is a central hub for the owner's side businesses and projects. SDLC is the first workflow, with future uses such as idea validation, market research, freelance prospecting, and content or outreach preparation.

This proposal supplements, but does not replace:

- [Approved Phase 1 design](2026-11-28-atrium-design.md)
- [Existing M1 implementation plan](../superpowers/plans/2026-11-28-atrium-m1.md)
- [Run-isolation ADR](../architecture/adr-001-run-isolation.md)

### Confirmed by the owner in this discussion

- Keep M1 focused on the Claude-only SDLC pilot; design for expansion.
- Factor both Claude and OpenAI subscriptions into the long-term architecture.
- Consider configurable static model assignments across the two providers.
- Atrium's long-term scope extends beyond pure SDLC.
- Plan for access away from the MacBook, including mobile approvals.
- Current authorization is to write this draft for Claude to read and consider, not to implement it.

### Proposals requiring review

All mechanisms, sequencing, acceptance additions, routing changes, and technical contracts below are recommendations. Exact model assignments, remote-access topology, non-SDLC workflow priority, and milestone allocation after M1 remain undecided. No new requirement should be inferred from an illustrative example.

## 2. M1 scope and expected experience

M1 remains local, Claude-only, and serial by default. Its success case is one small, owner-selected RCP improvement reaching an open PR with traceable QA and explicit owner approval.

| Step | Expected M1 behavior under the existing plan |
| --- | --- |
| Register | Add/list a local Git project through the CLI; configure setup, test/lint commands, and denied paths. |
| Refine | Enter an idea in the dashboard, refine requirements with PO, and explicitly lock them. |
| Plan | Produce design and dependent subtasks; add UI design where applicable. |
| Build | Work in a dedicated task worktree; route applicable reviews and QA; return findings to the developer. |
| Observe | Display board, refinement, inbox, task detail, timeline, run output, runner pauses, and basic activity/run-budget counters. |
| Recover | Preserve history and support the documented pause/resume and restart behavior; validate its limits before unattended use. |
| Approve and publish | Present a release summary; require QA and owner approval before engine-owned push/PR operations. The owner merges. |

M1 does not include Codex execution, a second business workflow, remote/mobile access, automatic merging, or increased concurrency. The dedicated Usage and full Agents views remain later work. Registration through a full Projects management UI is not specified in the detailed M1 plan.

Run-count guardrails can spread a task across usage windows. M1 must not promise a fixed completion time or completion within one subscription window. Initial real-project use should be a supervised pilot until safety and recovery claims have evidence.

## 3. Workflow improvements to evaluate

1. **Route by size and impact.** Distinguish trivial changes, clear features, bugs, UI work, and risky contract changes. Avoid redundant refinement/design stages when inputs already settle them. Preserve mandatory gates from the owner's operating model; any automated fast path needs explicit rules before adoption.
2. **Build focused handoffs.** Provide the relevant spec criteria, design excerpts, files, findings, decisions, and evidence to each role. Keep links to authoritative records and a way to retrieve more context; do not rely on an abbreviated summary as the sole source of truth.
3. **Reduce repeated validation.** Use appropriate subtask regression checks and final integration validation. Reuse evidence only when its commit, scope, commands, and environment remain applicable. Do not remove QA independence or weaken required checks to save runs.
4. **Classify failures before retrying.** Product defects, test defects, environment failures, malformed results, and usage limits need different responses. Preserve bounded review/question loops. Budget pauses should not create owner decision cards.
5. **Resume at the smallest valid stage.** A local correction should return to its developer on the same branch. Replan when the scope, contract, or dependency graph changes. Define invalidation of affected approvals, reviews, and completed subtasks.
6. **Keep engine state authoritative.** The engine determines stages, gate status, permissions, budgets, and release eligibility. The coordinator summarizes evidence and decisions. Prefer templates for routine facts; retain agent synthesis where judgment or explanation is useful.
7. **Forecast effort.** Estimate minimum calls and retry allowance before dispatch. The existing ten-runs-per-task-per-five-hour-window setting can be exhausted by normal refinement, planning, subtasks, reviews, final checks, and release preparation. Display why a task waits and its next eligible time.

Measure runs per completed task, repeated reads/tests, review loops, time spent waiting, and warranted versus avoidable owner interruptions during the smoke run. Use those observations to choose optimizations rather than adding roles speculatively.

## 4. Subscription-aware execution and static model assignments

Keep role identity, execution runner, model, and authentication mode separate. A future assignment should identify:

| Field | Intended meaning |
| --- | --- |
| Runner | Claude CLI, Codex CLI, or a future explicitly enabled API adapter. |
| Authentication mode | Subscription-backed access versus separately authorized API billing. |
| Model and effort | Explicit selection supported by that runner and account. |
| Usage pool | The account/subscription limit group consumed, including shared limits across models. |
| Unavailable policy | Wait by default, or use an explicitly permitted fallback. |
| Configuration version | The assignment policy used for this run. |

Recommendations:

- Make static assignments configurable by role/workflow, with deliberate project overrides if needed. Do not hardcode a provider into the role's identity or prompt.
- Validate account access and capabilities before dispatch. ChatGPT subscription access is not interchangeable with unrestricted GPT API access. Recheck current official support and unattended-use terms when adding each runner.
- Record requested and observed model/effort where reported, runner version, authentication mode without credentials, and policy version. Mark unavailable observations as unknown. Aliases can change over time; decide whether to use aliases or supported version pins deliberately.
- Track budgets by usage pool as well as model/runner. Different models on one subscription may share limits; independent per-model counters must not imply independent allowance.
- Count retries and probes consistently. Capture reported usage where available and label run-count budgets as estimates, not known remaining subscription capacity.
- Do not silently enable API billing, change the assigned model, or cross providers after a limit hit. Any fallback must preserve required capability, isolation, and review independence, and be recorded.
- Choose exact model assignments using account availability and small representative evaluations. No specific Claude/GPT model pairing is approved by this proposal.

M1 implication: preserve configuration boundaries and record useful provenance with the Claude runner. Do not add the Codex runner or a quota prediction system to M1 through this draft.

Official references consulted in this discussion (2026-11-28; availability and policies can change):

- [Codex authentication](https://learn.chatgpt.com/docs/auth)
- [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-basic)
- [Claude Code model configuration](https://code.claude.com/docs/en/model-config)

These references support configuration/authentication distinctions; they are not proof of this owner's model entitlements or blanket authorization for unattended subscription use.

## 5. Shared hub and workflow-specific behavior

The shared foundation should represent initiatives/workspaces, tasks, runs, artifacts, messages, decisions, approvals, execution policies, and history. Exact domain names and migrations remain design decisions; M1 does not need speculative tables for every future concept.

SDLC supplies Git repositories, branches/worktrees, code review, tests, and PR creation. Other workflows supply their own stages, deliverables, capabilities, and acceptance evidence. A non-code task should not require a Git repository, a developer role, or a test suite.

| Illustrative future workflow | Example deliverable | Example approval boundary |
| --- | --- | --- |
| Idea validation | Evidence-backed opportunity assessment | Decision to invest more time or money. |
| Market research | Sourced market/competitor report | Acceptance of findings or next experiment. |
| Freelance prospecting | Qualified lead list and outreach drafts | Explicit authorization before sending messages. |
| Content preparation | Reviewed copy and assets | Explicit authorization before publishing. |

Keep capabilities and external actions explicit. Approval to draft is not approval to send, publish, spend, deploy, or release. Data access, retention, credentials, and evidence requirements will differ by workflow.

Prefer a reusable core with an SDLC implementation first. Qualify the existing claim that new pipelines require no engine changes: the second real workflow should test that assumption. Do not build a general workflow language or integration marketplace in M1.

## 6. Mobile access and deployment direction

Separate responsibilities logically before distributing them:

- **Dashboard/control service:** task state, history, decision inbox, authentication, and approval validation.
- **Execution worker:** local files/tools, subscription CLI sessions, bounded commands, and task execution.

M1 can keep both in one local process/deployment and use SQLite. Logical separation does not require a hosted service, separate database, or distributed queue now.

Two future availability goals need separate decisions:

1. **Mac online:** authenticated remote access to the service can allow mobile review/approval while execution stays on the Mac. The Mac and service must remain reachable.
2. **Mac asleep/offline:** an independently available control service can store approvals until a worker reconnects. Approving does not mean execution has occurred; show queued versus executed state clearly.

A responsive web dashboard is a candidate first mobile surface; a native app is not assumed. Compare private remote access with a hosted control service when this milestone is scoped. Choose authentication, transport protection, notification channel, hosting cost, and offline behavior then.

Future remote approval contracts should bind the authenticated owner action to an immutable artifact/commit revision, task generation, target action, and decision ID. Reject stale or replayed requests, audit every outcome, and keep subscription/GitHub credentials on the appropriate trusted execution side. Notifications should link to authenticated review, not act as reusable approval links.

Do not expose the current loopback API by simply changing its bind address. Remote access introduces a new security boundary and requires architecture/security review. An online dashboard alone cannot make offline Mac workers continue running; an always-on execution host is a separate future choice.

## 7. Safety and reliability feedback to reconcile

These are documentation-review concerns, not confirmed code defects. Claude should first identify existing implementation/test evidence for each:

| Concern | Proposed resolution | Evidence to request |
| --- | --- | --- |
| Instruction isolation is not execution confinement | Separate global-instruction exclusion from filesystem, environment, subprocess, and network restrictions. Include setup/test scripts and ambient credentials in the threat model. | Synthetic canary tests, denied-path and outside-worktree checks, descendant termination, documented residual risk. |
| Database updates and external effects are not one atomic operation | Persist stable effect intent/outcome; reconcile Git/GitHub state on restart. Establish worker ownership and per-task serialization. | Crash injection around commits, push, PR creation, and result persistence; no duplicates or overlapping retried writers. |
| Task approval may outlive reviewed code | Bind QA and approval to the exact reviewed revision, task generation, and release target; invalidate stale evidence. | Changed HEAD, dirty worktree, send-back, and repeated requests cannot reuse old approval. |
| Loopback binding alone does not authorize dashboard actions | Define Host/Origin validation and an appropriate local session/control credential. | Foreign-origin, invalid-host, and unauthorized mutation requests are rejected; intended UI/SSE still works. |

Use the smallest sufficient implementation. A small SQLite effect journal may be enough for recovery; no new infrastructure is implied. Accepted trust assumptions and residual risks must be explicit before unattended operation on valuable projects.

## 8. Proposed delivery sequence

1. **Review and reconcile now:** compare this proposal with current code/tests, preserve valid completed work, and identify material owner decisions.
2. **M1:** complete the existing Claude-only SDLC pilot with agreed safety/recovery contracts and targeted evidence. Keep Codex, remote access, and other workflows deferred.
3. **Subsequent milestone candidate:** introduce Codex subscription execution and static role/model assignments with explicit usage-pool and fallback policies. Retain the existing M2 direction unless separately revised.
4. **Subsequent milestone candidates:** secure mobile approvals and one non-SDLC workflow. Their relative order and numbering are not decided; choose based on owner priority and dependencies.
5. **Later, if justified:** always-on control/worker hosting, higher concurrency, more integrations, and explicitly authorized API execution.

Do not treat this sequence as an approved expansion of M1 or a replacement for the current milestone plan.

## 9. M1 acceptance and document reconciliation

The existing plan calls for a fake-runner end-to-end lifecycle, the applicable test/type checks, and an owner-present real RCP smoke run. Recommended additions for review are representative finding/correction, limit pause/resume, restart reconciliation, and stale-approval rejection scenarios. Test these safely with synthetic fixtures before the real-project pilot.

Record actual run counts and usage windows, whether the working checkout remained protected, warranted versus avoidable escalations, and the resulting PR. No release action is authorized by this draft; QA and the owner's required HITL validation remain prerequisites under the existing operating model.

Reconcile these discrepancies without silently changing scope:

- Who performs commits/pushes: broad design language versus engine-owned operations in the detailed plan.
- Send-back destination: Building in the design versus Planning in the detailed plan; consider a correction-versus-replan rule.
- Usage: deferred soft budgets in the broader milestone description versus explicit M1 guardrails/activity counters in the implementation plan.
- Projects UI versus CLI registration in M1.
- Architecture review triggers and their routing in a pipeline currently tagged for UI/security review.
- How dashboard approval satisfies the owner's required HITL validation phrase.
- Which design items marked `[call]` are accepted versus still proposals.

## 10. Requested response from Claude

Read this draft alongside the approved design and current M1 plan. For each substantive recommendation, report **already covered**, **partially covered**, **missing**, or **disputed**, with concise file/test evidence. Do not infer completion from file presence alone.

Recommend the smallest changes to the existing plan, identify decisions that require the owner, and distinguish M1 work from later work. Do not rewrite completed work, begin expansion, or change source/configuration solely because this draft exists. Await implementation authorization where it is not already present in Claude's session, and retain all QA/HITL release gates.
