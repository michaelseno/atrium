# Design Specification — Atrium Dashboard Revamp

Status: ready for frontend implementation · Branch: `feature/ui-revamp` · Scope: frontend only (`src/web/`)
Approved mockups (binding for layout, type, colour, spacing): `docs/uiux/mockups/CombinedActive.dc.html` (home, work in progress) and `docs/uiux/mockups/CombinedFirst.dc.html` (home, first visit). This spec does not re-describe them; it adds the rules, states, data mapping and the pages the mockups do not show.

---

## 1. Feature Overview

Replace the top-header + kanban UI with a sidebar app shell and a home page that tells the owner, in one look, (a) what Atrium is for, (b) what needs them right now, and (c) what the agents are doing. Every other page (Refinement, Task detail, Needs you, Tasks, Agents, Projects) moves to the same visual system. No server, API, or data-model changes.

## 2. User Goal

The single owner wants to:
1. Understand on first open what Atrium does and how to start (type an idea, pick a project).
2. See immediately whether anything needs them, and act on it in place.
3. See that work is progressing (which stage, which agent, what is happening now) without reading raw logs.
4. Know, on every screen, what happens next and whether anything is needed from them.

## 3. UX Rationale

- **The owner only acts at two points** (refine/lock at the start, approve at the end) plus occasional escalations. The UI is organised around that: "Needs you" is always the first thing after the idea box, in amber, with a count in the sidebar.
- **Two home layouts** (guided vs. dashboard) because an empty dashboard communicates nothing ("no direction"), while a guided hero is noise once work exists.
- **One 6-step progress model** (Refine → Plan → Build → Final QA → Approve → PR) used on home, Tasks, Task detail and Refinement, so the owner learns it once. The two owner steps (Refine, Approve) are labelled "You" in "How it works".
- **A "now" line per task** translates engine state into one sentence that always ends with whether the owner is needed.
- **Status is never colour-only**: each status has a glyph, a text label and a distinct lightness.
- ui-ux-pro-max guidelines applied: skeletons for loads > 300 ms, submit feedback (busy → success/error), visible focus rings, step indicators with "n of m" text.

## 4. User Flow

```
First visit ──> Home (guided) ──type idea + pick project──> Refinement chat (/tasks/:id/refine)
                     │ no project registered → "Connect a project" card with CLI command
Refinement: chat with Product owner ⇄ spec draft panel ──readyToLock──> Lock (confirm) ──> Task detail
Task detail: Plan → Build (subtasks loop) → Final QA          (owner: nothing needed; watch)
   │ escalation / engine error ──> Needs you (sidebar badge, home panel) ──answer/retry──> continues
Final QA passes ──> "Approve release" card ──Review & approve dialog──> Approve ──> Releasing ──> PR opened (link)
                                              └──Send back (notes required)──> Planning
```

## 5. Information Hierarchy

Home, dashboard state (top → bottom): compact idea bar → Needs you panel → Active tasks (2fr) | Live activity (1fr) → "How Atrium works" (collapsed).
Home, guided state: purpose badge + h1 statement → idea box → How it works (4 steps) → Needs you / Active tasks empty cards.
Every other page: page header (h1 + one-line purpose/status sentence) → owner actions (amber) → primary content → secondary/system detail (collapsed by default).

---

## 6. Layout Structure

### 6.1 App shell

```
┌──────────────┬───────────────────────────────────────────────┐
│ [■] Atrium   │  <main id="main">  max-width 1180, padding     │
│ [+ New idea] │   28px 36px 48px (guided: 48px 40px 56px,      │
│ Home         │   max-width 1120)                              │
│ Needs you (2)│                                                │
│ Tasks        │                                                │
│ Agents       │                                                │
│ Projects     │                                                │
│              │                                                │
│ ┌──────────┐ │                                                │
│ │CLAUDE    │ │                                                │
│ │USAGE     │ │                                                │
│ │window n/m│ │                                                │
│ │week   n/m│ │                                                │
│ └──────────┘ │                                                │
│ [◐ Dark]     │                                                │
└──────────────┴───────────────────────────────────────────────┘
```
- Sidebar: `<nav aria-label="Main">`, width 232–256 px, sticky full-height, own scroll if short viewport. Order exactly: brand, New idea (primary button), nav links (Home, Needs you + count badge, Tasks, Agents, Projects), spacer, Usage card, Theme toggle.
- Global banners (above page content, inside `<main>`, full width): "Atrium is starting", "Live updates reconnecting", "Claude paused" (see §8.10).
- Skip link "Skip to content" remains first focusable element.

### 6.2 Routes

| Path | Page | Notes |
|---|---|---|
| `/` | Home | Removes the current `useLandingRedirect` to `/inbox` (home now shows Needs you first). |
| `/needs-you` | Needs you | New path. `/inbox` → `<Navigate to="/needs-you" replace>`. |
| `/tasks` | Tasks (former Board) | New path. |
| `/tasks/:id` | Task detail | unchanged |
| `/tasks/:id/refine` | Refinement | unchanged |
| `/agents` | Agents | new |
| `/projects` | Projects | unchanged |
| `/new` | — | Redirect to `/?focus=idea` (home focuses the idea box). Sidebar "New idea" links to `/?focus=idea`. |
| `*` | Not found | Shell + "This page doesn't exist." + link "Go to Home". |

### 6.3 Page sketches (pages not in mockups)

Refinement (≥1024 px):
```
← Home   [Task title h1]                       project · Refine step
[6-step bar, step 1 current]   Now: "Product owner is writing a reply…"
┌ Conversation ─────────────────────────┐ ┌ Spec draft  [Draft|Ready] ┐
│ (PO) bubble, left                     │ │ ready banner + [Lock spec]│
│                    bubble (You), right│ │ markdown, scrolls          │
│ … typing indicator                    │ │                            │
├───────────────────────────────────────┤ │                            │
│ [textarea, 2–8 rows]  [Send]          │ │                            │
│ Ctrl/Cmd+Enter to send                │ └────────────────────────────┘
└───────────────────────────────────────┘   panel: 400px, sticky top 24
```
Task detail (≥1200 px):
```
Tasks / [title]                                [View pull request ↗] [Cancel task]
h1 title · project · branch (mono) · created
[6-step bar with labels; current step sub-label "Build · subtask 2 of 3"]
Now line
(warnings) (Needs you section — full decision cards, amber)
┌ Timeline (2fr) ─────────────────┐ ┌ Subtasks (1fr) ─────┐
│ ── Stage: Plan ──               │ │ S1 card             │
│ (AR) Architect · 3m · done ▸    │ │ S2 card (escalated) │
│ (BE) Backend dev · running 4m   │ │ S3 card             │
│ [Show system details] toggle    │ └─────────────────────┘
└─────────────────────────────────┘
```
Needs you: h1 + sentence, then groups in this order, each an `<section>` with h2 and count: "Approve release", "Decisions", "Problems", "Your turn in refinement". Cards are full width (max 860 px).
Tasks: h1 + sentence, then stage groups (vertical sections), each a card grid `repeat(auto-fill, minmax(320px,1fr))`.
Agents: h1 + counts summary strip + usage detail, then grid `repeat(auto-fill, minmax(280px,1fr))` of 11 role cards.
Projects: h1, list of project cards (one column, max 860), then "Register a project" help card.

---

## 7. Components

| Component | Purpose | Used on |
|---|---|---|
| `Sidebar` / `MobileTopBar` + `NavDrawer` | Shell navigation | all |
| `UsageMeters` | Runs this window/week from `/api/agents/activity.guardrails`; paused runner note from `/api/runners` | sidebar, Agents |
| `ThemeToggle` | light/dark switch | sidebar |
| `IdeaComposer` (variants `hero`, `compact`) | New-idea form | Home |
| `ProjectPicker` | `<select>` of projects | IdeaComposer |
| `ConnectProjectCard` | No-project empty state with CLI command + Copy | Home, Projects |
| `StepProgress` (sizes `sm`, `lg`) | 6-step bar | Home, Tasks, Task detail, Refinement |
| `NowLine` | One-sentence current status per task | Home, Tasks, Task detail, Refinement |
| `NeedsYouCard` (variants: `approve`, `decision`, `problem`, `reply`, `lock`; density `compact`/`full`) | Owner actions | Home, Needs you, Task detail |
| `ApproveDialog` | HITL approval | from approve cards |
| `SendBackDialog` | Notes-required send back | from approve cards |
| `ConfirmDialog` | Cancel task, Lock spec | Task detail, problem cards, Refinement |
| `TaskCard` | Title, project, StepProgress sm, NowLine | Home, Tasks |
| `ActivityFeed` | Recent cross-task events | Home |
| `ChatTranscript`, `ChatComposer` | Refinement chat | Refinement |
| `SpecPanel` | Spec draft + lock | Refinement |
| `SubtaskCard` | Subtask status | Task detail |
| `TimelineList` (replaces `Timeline`) | Grouped job rows, messages, stage dividers | Task detail |
| `RoleAvatar` | 28 px (sm 22 px) circle with role initials + state ring | everywhere roles appear |
| `StatusPill` | Glyph + label per status token | everywhere |
| `AgentCard` | Role card | Agents |
| `PageState` (replaces `Async`) | skeleton / error / starting / empty wrapper | all |
| `Banner` | global notices | shell |
| `CopyButton` | copy CLI command | ConnectProjectCard, Projects |

Existing components kept and restyled: `Dialog` (behaviour unchanged), `Markdown` (unchanged), `RunViewer` (unchanged behaviour), `DecisionCard` logic (split into variants, same API calls).

### 7.1 Role vocabulary (single source: `src/web/roles.ts`)

| role | Display name | Initials | Plain-language description (Agents page) |
|---|---|---|---|
| coordinator | Coordinator | CO | Turns blockers into one clear question for you and writes the release summary you approve. |
| po | Product owner | PO | Chats with you to turn your idea into a clear spec with acceptance criteria. |
| architect | Architect | AR | Designs the change and splits it into small, ordered subtasks. |
| uiux | UI/UX designer | UX | Writes the design spec when the work changes what you see on screen. |
| dev-backend | Backend dev | BE | Writes server-side code and tests for a subtask, then commits it. |
| dev-frontend | Frontend dev | FE | Writes interface code and tests for a subtask, then commits it. |
| design-reviewer | Design reviewer | DR | Checks UI subtasks against the design spec and asks for fixes. |
| security-reviewer | Security reviewer | SR | Reviews subtasks that touch security and asks for fixes. |
| qa | QA | QA | Runs your project's tests on every subtask, and once more on the whole change. |
| quality-reviewer | Quality reviewer | QR | Checks the finished work against the acceptance criteria before you see it. |
| release-manager | Release manager | RM | Prepares the branch and writes the pull request title and description. |
| owner (messages) | You | — | Avatar uses accent background. |
| unknown | the raw role string, title-cased | first 2 letters | — |

Activity verb (for NowLine, "working" state): po "is refining the spec", architect "is planning subtasks", uiux "is writing the design spec", dev-* "is writing code", design-reviewer "is reviewing the design", security-reviewer "is reviewing security", qa "is running tests", quality-reviewer "is checking the finished work", release-manager "is preparing the pull request", coordinator "is summarising".

### 7.2 Data mapping (all from existing endpoints)

**Stage → 6 steps.** `refining`=1 Refine, `planning`=2 Plan, `building`=3 Build, `final_review`=4 Final QA, `awaiting_approval`=5 Approve, `releasing`=6 PR (current), `pr_opened`=all 6 complete, `cancelled`=cancelled style; on Task detail the reached step = last `stage_changed.payload.from` before cancel; on cards (no timeline) show all segments in cancelled style with label "Cancelled".

**Step segment states:** complete (accent), current (accent + label bold + `aria-current="step"`), current-needs-you (needs-you solid; used when the task is in Needs you), upcoming (track colour), cancelled (track colour, label struck through is NOT used — label "Cancelled" shown instead).
Sub-label under current step (lg size only): Build → "subtask {done+1} of {total}" (from `subtasks`, `done` = count stage `done`); Refine → "your turn" / "ready to lock" / blank; Approve → "your turn".

**Needs-you items** (one shared hook `useNeedsYou()`; sidebar, Home and Needs you page read the same store):
| Item | Source | Variant |
|---|---|---|
| Approve release | open decision, `kind=final_approval` | approve |
| Decision | open decision, `kind=escalation`, no option has `action` | decision |
| Problem (engine error) | open decision, `kind=escalation`, any option has `action` | problem |
| Ready to lock | task `stage=refining` and `readyToLock=1` | lock |
| Your turn | task `stage=refining`, `readyToLock=0`, timeline has ≥1 message and the last message `fromRole !== "owner"` | reply |
Count = number of items. Fetch: `listOpenDecisions` + `listTasks` + `getTimeline` for each refining task (cap 10, most recently updated). Refetch debounced 500 ms on any SSE event and on reconnect.

**NowLine rules** (first match wins; always ends with an owner sentence):
1. Task has a needs-you item → amber: "Waiting for you: {item title}." + inline button (same action as the card).
2. `refining`, PO activity `working` with this `taskId` → "Product owner is writing a reply · nothing needed from you yet."
3. A role's activity has `taskId === task.id`: `working` → "{Role} {verb}{ for “{subtask title}” if exactly one subtask is in_progress} · started {relative since} · nothing needed from you." `queued` → "{Role} is up next · nothing needed from you." `waiting` → "{Role} is paused: {reason text}{ until HH:MM} · resumes automatically, nothing needed from you."
4. `releasing` → "Pushing the branch and opening the pull request · nothing needed from you."
5. `pr_opened` → "Pull request opened." + link "View on GitHub ↗" (only if `prUrl` passes the existing `safeUrl` check).
6. `cancelled` → "Cancelled. The branch and worktree were kept."
7. Fallback → "Between steps — the next agent starts shortly · nothing needed from you."
Wait reason text: `budget:task` "this task used its run allowance for the current window"; `budget:window` "the Claude usage window is full"; `budget:week` "the weekly Claude limit is reached"; `limit` "Claude rate limit"; missing → "waiting for Claude".
Known limitation: activity reports one task per role; other tasks the same role is queued on fall to rule 7.

**Activity feed (Home).** Bootstrap: fetch timelines of up to 5 non-terminal tasks with the latest `updatedAt` (plus tasks reaching `pr_opened` in the last 24 h), take events, merge, newest first, keep 8. Live: prepend SSE events (`taskId`, `type`, `payload`) as they arrive, de-duplicated by event `id`. Only these types are shown:
| type | Sentence |
|---|---|
| stage_changed | "{Task} moved to {Step label}" |
| job_started | "{Role} started on {Task}" |
| job_finished | done: "{Role} finished: {summary ≤ 90 chars}"; changes_requested: "{Role} asked for changes on {Task}"; question: "{Role} asked a question"; blocked: "{Role} is blocked on {Task}" |
| job_failed | "{Role} failed on {Task}" (failed style) |
| job_waiting | "{Role} is waiting ({reason text})" |
| decision_opened | "{Task} needs you" (needs-you style) |
| decision_answered | "You answered on {Task}" |
| commit | "Commit {sha7} on {Task}" |
| subtask_created | "Architect added subtask “{title}”" |
| runner_paused | "Claude paused" |
| warning | "Warning on {Task}: {message ≤ 90}" |
Everything is plain text (no Markdown). Relative time in mono: "now" (<60 s), "{n}m", "{n}h", "{n}d"; `<time dateTime>` with full local datetime in `title`.

**Timeline (Task detail).** Group `job_started` + matching `job_finished|job_failed|job_cancelled|job_superseded` by `payload.jobId` into one *job row*: avatar, role name, mode label (refine/work/answer/final/replan/summarize_blocker/release_summary → "Refining", "Work", "Answering", "Final check", "Re-planning", "Summarising blocker", "Release summary"), StatusPill (running=working, done=done, changes_requested="Changes requested" (needs-you text style is NOT used — neutral warning uses waiting tokens), question, blocked/failed=failed, cancelled/superseded=idle), duration = end.createdAt − start.createdAt formatted "42s", "3m 10s", "1h 4m"; running rows show "running · 4m" updated every 30 s. Summary text below (plain). "Show output" = existing `RunViewer` with `payload.runId`.
Messages → chat-like rows (avatar, "From → To", body via `Markdown`). `stage_changed` → horizontal divider "Stage: {Step label}". `decision_opened/answered`, `commit`, `warning`, `verification`, `pr_opened`, `pr_failed`, `engine_error`, `job_waiting` → compact system rows with icon. All other types (job_enqueued, snapshot, worktree_ready, doc_written, spec_written, effect_failed, job_recovered, stale_result_dropped, transition_error, commit_empty, commit_blocked, commit_failed, job_unparseable, subtask_created, task_created) → hidden unless "Show system details" is on (default off; persisted in localStorage `atrium.timeline.system`). Unknown types → system row with `type.replace(/_/g," ")`.

**Subtask current agent.** Interim (no API change): resolve the step list client-side from `area` and `tags` mirroring `pipelines/sdlc.json` v2: `[dev-{area}, design-reviewer if tags has "ui", security-reviewer if tags has "security", qa]`; current role = `steps[stepIndex]` when `stage=in_progress`. Implemented in one function `subtaskSteps()` with a comment pointing at the pipeline file. If the server later supplies `currentRole` (see §14.4) use it instead. If `stepIndex` is out of range, show area only.

**Subtask spec.** Server returns `spec` as the parsed object (`{description, acceptance[], ...}`), not a string as typed in `api.ts`. Type it `unknown` and read defensively.

---

## 8. Interaction Behavior

### 8.1 Shell
- Nav link click → client route; active link styled `nav-active` + `aria-current="page"`. `/tasks/:id*` marks "Tasks" active.
- Needs you badge: hidden at 0; shows count (cap display "9+"); `aria-label="Needs you, {n} items"` on the link.
- After every route change focus moves to the page `<h1>` (`tabIndex=-1`); document title = "{Page} · Atrium" (Needs you: "({n}) Needs you · Atrium" when n>0).
- Theme toggle: button `aria-pressed` (true = dark), label "Dark theme". Click → sets `data-theme` on `<html>` and localStorage `atrium.theme` = `light|dark`. Default light; `prefers-color-scheme` is ignored (owner decision). A ≤6-line inline script in `index.html` applies the saved theme before first paint (wrapped in try/catch; storage failure = light). Replace `<meta name="color-scheme" content="light dark">` handling: set `color-scheme` from `data-theme` in CSS.

### 8.2 Home — layout switching
- `hasWork = any task with stage ∉ {pr_opened, cancelled} OR needsYou.count > 0`.
- `hasWork` true → dashboard layout; false → guided layout. Evaluated on every data refresh.
- On first load (tasks, decisions or projects not yet loaded) render a neutral skeleton (idea box + two blocks) and choose the layout only once all three have arrived, so the layout does not flash.
- The idea draft (text, project, title override) is held in Home state above both layouts, so a switch never loses typing; if the idea box had focus, focus is restored to the new box after the switch.
- `?focus=idea` → focus the idea textarea on mount, then remove the param (`replace`).

### 8.3 Home — guided layout (mockup CombinedFirst)
- Badge text: "Your AI software team · {roles.length} agents ready" (roles from activity; if activity unavailable: "Your AI software team").
- How it works: 4 cards, text exactly as mockup.
- Lower row: Needs you empty card ("Nothing yet. Approvals and questions from your agents will appear here.") and Active tasks empty card ("No tasks running. Start an idea above and you'll see its progress here."). If any finished tasks exist, append to the Active tasks card: "Last finished: {title} — {PR opened|Cancelled}" link + "All tasks ({n}) →" link to `/tasks`.

### 8.4 New idea (IdeaComposer)
Fields: idea `<textarea>` (hero: 3 rows; compact: 1 row auto-growing to 6), project `<select>`, derived task name.
- **Task name**: API requires `title` (1–200). Derived = first non-empty line of the idea, whitespace collapsed, cut at 80 chars on a word boundary + "…". Shown under the box once idea is non-empty: "Task name: {derived} · Edit". "Edit" reveals an `<input>` (maxLength 200, prefilled); once edited, the override is used. (Open question Q1.)
- **Project**: preselect order: `?project=` param → localStorage `atrium.lastProject` (if still registered) → first project. Saved on successful submit.
- **Validation**: Submit enabled when idea.trim() is 1–20 000 chars and a project is selected and title resolves non-empty. Over 20 000 → inline error "Ideas can be up to 20,000 characters ({n} now)." under the textarea, `aria-invalid`.
- **Submit** (button "Start refining →" or Ctrl/Cmd+Enter in the textarea): button label "Starting…", all fields disabled, `aria-busy` on form.
  - Success (201) → navigate to `/tasks/{id}/refine`; clear draft.
  - 404 project → error "That project is no longer registered. Pick another project." and reload projects.
  - 503 → "Atrium is still starting. Your idea is kept — try again in a few seconds."
  - 400/other → "Couldn't start the task: {message}". Draft kept, fields re-enabled, focus to the error (role="alert").
- **No projects registered** → IdeaComposer replaced by ConnectProjectCard: h2 "Connect a project first", text "Atrium works on git repositories you register from the terminal. Run this in the Atrium folder, then come back:", `<pre>` with `CLI_REGISTER`, CopyButton, secondary button "Check again" (reloads projects; busy label "Checking…"; if still none: status text "Still no projects found."). Explain `<path>` = repo folder and `--test` = the command that runs its tests.

### 8.5 Home — dashboard layout (mockup CombinedActive)
- Idea bar: compact IdeaComposer, label "What should your agents work on next?".
- Needs you panel: header "Needs you · {n}" + sub "Agents keep working on everything else while these wait." Up to 4 compact cards (2-column grid); if more: link "See all {n} →" `/needs-you`. When n=0 the panel becomes a one-line neutral strip: "Nothing needs you right now. You'll see approvals and questions here."
- Compact card actions (inline):
  - approve: "Review & approve" → ApproveDialog; "Send back" → SendBackDialog.
  - decision: "Answer" → navigates to `/needs-you#d-{id}` (options need reading; not answered inline).
  - problem: primary = the `retry` option ("Retry" label from card) → answers immediately; "Cancel task" → ConfirmDialog; "Details" link → `/needs-you#d-{id}`.
  - reply: excerpt of the PO's last message (plain text, first 140 chars, Markdown markers `#*\`` stripped) + "Open chat" → refine page.
  - lock: "The spec is ready to lock." + "Review & lock" → refine page.
- Active tasks: non-terminal tasks sorted needs-you first, then `updatedAt` desc; max 5, then "All tasks ({n}) →". Header right: working dot + "{counts.working} agents working" (0 → "No agents working right now", no dot).
- Live activity: §7.2, header "Live activity", empty "No recent activity yet."
- "How Atrium works": `<details>` closed by default; content per mockup.

### 8.6 Refinement
- Header: "← Home" link, h1 task title, project name, StepProgress lg at step 1, NowLine.
- Transcript (`<ol aria-label="Conversation">`): PO/agent messages left (avatar + role name, body via `Markdown`), owner messages right ("You", plain text, `white-space: pre-wrap`). Timestamps HH:MM under each bubble. Optimistic pending bubbles keep the existing logic (sending… → sent, removed once the server copy appears).
- Empty transcript: "The product owner is reading your idea and will reply here shortly. Nothing needed from you yet."
- Typing indicator below the last bubble: PO `working` on this task → working dot + "Product owner is writing…"; PO `queued` → "Product owner is up next…"; PO `waiting` → "Product owner is paused: {reason}{ until HH:MM}."; owner sent last and none of these → "Message sent. The product owner will reply shortly."
- Composer: textarea (2–8 rows auto-grow, label "Reply to the product owner" visually hidden + placeholder "Answer questions or add details…"), Send button; Ctrl/Cmd+Enter sends; hint "Ctrl or Cmd + Enter to send". Send disabled when empty or > 20 000 chars. Errors: role="alert" under the composer, text restored to the box (existing behaviour); 503 → "Atrium is still starting — your message is kept."
- Transcript auto-scrolls to the newest message only if the user was already within 80 px of the bottom; otherwise a "New message ↓" button appears.
- SpecPanel: header "Spec draft" + StatusPill: `readyToLock` → done style "Ready to lock"; else idle style "Draft — still refining". Body: `Markdown` (or "No draft yet. The product owner writes it here as you talk."). Scrolls independently.
- Ready state (readyToLock && stage=refining): banner at panel top (done-soft bg): "The product owner thinks the spec is complete. Read it, then lock it to start the build. You can keep chatting if something is missing." + primary "Lock spec…". The same banner (one line + button) appears above the composer on narrow screens.
- Not ready: Lock button disabled with `aria-describedby` hint "Available once the product owner marks the spec ready."
- Lock click → ConfirmDialog "Lock the spec and start the build?" Body: "The architect will plan the work and the agents will build and test it. The spec can't be edited after this. You'll hear from Atrium only if the agents get stuck, and when the result is ready for your approval." Buttons: "Keep refining" (autofocus) / "Lock and start" (busy "Locking…"). Success → navigate to `/tasks/{id}` with a one-time status banner "Spec locked. The architect is planning subtasks — nothing needed from you." Failure (409) → dialog shows error "Couldn't lock: {message}" and stays open.
- Read-only (stage ≠ refining): composer replaced by "This spec was locked. Follow progress →" link to task detail; Lock hidden.

### 8.7 Task detail
- Header per §6.3. "View pull request ↗" shown only when `prUrl` passes `safeUrl`; opens new tab `rel="noopener noreferrer"`. "Cancel task" (secondary, danger text) shown when stage ∉ {pr_opened, cancelled}.
- Refining tasks: show a primary "Continue refining →" button in the header instead of the timeline being primary.
- `task.warning` and `warnings[]` → waiting-tone notices (role="status") under the NowLine.
- Open decisions → "Needs you" amber section with full NeedsYouCards (same component as the Needs you page).
- SubtaskCard: key (mono) + title; area chip ("Backend"/"Frontend") and tag chips ("UI", "Security"); StatusPill: pending="Not started"(idle), in_progress (working if the holding role is working on this task, else queued "In progress"), done="Done", escalated="Escalated — needs your decision"(escalated, card gets 3 px escalated left border + link "Go to decision" to the decision anchor); step chips row showing resolved steps with the current one highlighted and completed ones checked; holder line "{avatar} {Role} has it"; "Rework loops: {loopCount}" (always shown; tooltip-free text "times reviewers sent it back"). Expand toggle "Details" shows spec description + acceptance list (plain text).
- Subtasks empty: planning → "The architect is splitting the work into subtasks." Other stages → "No subtasks."
- Timeline per §7.2; chronological, oldest first; header has "Jump to latest ↓" link and the system-details toggle (`role="switch"`, `aria-checked`).
- Cancel → ConfirmDialog (existing copy, buttons "Keep task" autofocus / "Cancel task" danger). Success → status banner "Task cancelled. The branch and worktree were kept." Failure → alert in dialog.

### 8.8 Needs you
- h1 "Needs you", sentence: n>0 "{n} {item|items} waiting for you. Agents keep working on everything else." n=0 "Nothing needs you right now. When agents finish a task or get stuck, it shows up here." + link "See what's running →" `/tasks`.
- Each card `id="d-{decisionId}"` (or `t-{taskId}` for reply/lock); on hash navigation scroll into view and focus the card heading.
- **approve (full)**: tag "APPROVE RELEASE", task title link, project; "Release summary" (`Markdown` of `card.summaryMarkdown`, collapsible after 12 lines with "Show all"); PR preview (title + body via `Markdown`; none → "No pull request text was provided; the task title will be used."); "Reviewed commit {sha7}" (mono); actions "Review & approve…" (opens ApproveDialog), "Send back…" (SendBackDialog).
- **ApproveDialog** (title "Approve and open the pull request?"): on open re-fetches `getTask(taskId)` (existing behaviour). Shows a definition list: Task {title}; Branch {branch, mono}; Reviewed commit {sha7, mono, full sha in `title`}; PR title {prTitle or "Task title will be used"}; PR body (`Markdown`, scroll box max-height 40vh, `tabIndex=0`, labelled "Pull request description"). Sentence: "Approving is your sign-off. Atrium will push this branch at this commit and open the pull request on GitHub." Buttons "Not yet" (autofocus) / "Approve and open PR". Approve disabled while loading, on load error, or when branch or reviewedSha is missing (then show role="alert" "Can't confirm what will be pushed. Close and reload before approving."). Click → busy "Approving…" (dialog stays open, buttons disabled, Esc ignored while busy). Success → dialog closes, status banner "Approved. Atrium is pushing the branch and opening the PR — the link appears on the task when it's ready.", card removed on refetch, focus to the Needs you h1/panel heading. 409 → in-dialog alert "This approval is out of date: {message}. Close and reload to review the latest version." Other → "Couldn't approve: {message}".
- **SendBackDialog** ("Send this back to the team?"): textarea "What should change?" (required, 1–20 000), hint "The architect re-plans with your notes; the task returns to Plan." Buttons "Keep reviewing" (autofocus) / "Send back" (disabled until notes non-empty; busy "Sending…"). Success → banner "Sent back. The architect will re-plan with your notes." Error inline.
- **decision (full)**: tag "DECISION", title, context (`Markdown`), options as radio-like cards each with label, tradeoffs and a "Choose this" button; "Recommended" chip on the option whose label appears in `recommendation` (case-insensitive exact label match; otherwise show recommendation text below options as "Recommendation: …"); "Or write your own answer" textarea + "Send answer". Busy "Sending…" disables all. Success → banner "Answer sent. The agents continue from here — nothing else needed." Error inline.
- **problem (full)**: tag "PROBLEM" (failed tone), title, context (`Markdown`), options with `action`: retry → primary "Retry" (label from option), cancel → "Cancel task…" (ConfirmDialog). No free-text answer. Success retry → "Retrying. The agent will run again."
- **reply / lock**: as compact variants with full PO excerpt (up to 400 chars).
- Group order: Approve release, Decisions, Problems, Ready to lock + Your turn (one group "Your turn in refinement"). Within group: oldest first (`createdAt`).

### 8.9 Tasks
- h1 "Tasks", sentence "{active} in progress · {done} finished." Groups (h2 with count): Refine, Plan, Build, Final QA, Approve, Releasing — each only if non-empty; then "Finished" (pr_opened) and "Cancelled" as `<details>` closed by default. All empty → empty state "No tasks yet. Describe an idea on Home to start one." + button "New idea".
- TaskCard: title link (refining → refine page, else detail), project name, StatusPill (needs-you if in needs-you set), StepProgress sm, NowLine (compact, 2-line clamp), current agent avatar (sm). `task.warning` → "⚠ Needs attention" text with the warning in visually-hidden text.
- Project filter `<select>` "All projects" shown only when > 1 project; persisted in localStorage `atrium.tasks.project`.

### 8.10 Agents
- h1 "Agents", sentence "{working} working · {queued} queued · {waiting} waiting · {idle} idle. Agents pick up work automatically — you never assign them."
- Usage detail card (same data as sidebar, larger) + paused runner notice if `pausedUntil` in the future: "Claude is paused until HH:MM (rate limit). Agents resume automatically — nothing needed from you."
- AgentCard (ROLES order, table §7.1): avatar with state ring, name, description, StatusPill (working/queued/waiting/idle), current task link (title from tasks list; fallback id last 6), "for {relative since}" when working, waiting: "{reason text} · until HH:MM". Idle: "Idle — waiting for work."
- Live: refetch on SSE events (existing `useLive`), relative times tick every 30 s.

### 8.11 Projects
- h1 "Projects", sentence "Git repositories your agents can work on."
- Project card: name (h2), path (mono, selectable), GitHub repo (if present), test command and default branch read defensively from `settings.commands.test` / `settings.defaultBranch` (omitted if missing), "{n} active tasks", button "Start an idea here →" → `/?project={id}&focus=idea`.
- "Register another project" card always below: CLI command + CopyButton + explanation of `<path>` and `--test`. "New projects appear here automatically after you run the command — or [Check again]."
- Empty: ConnectProjectCard only.
- CopyButton: `navigator.clipboard.writeText`; success label "Copied" for 2 s + status message; failure → select the `<pre>` text and status "Press Ctrl/Cmd+C to copy."

### 8.12 Global banners
- **Starting**: shown while `/api/agents/activity` returns 503: "Atrium is starting up. You can look around; actions unlock in a few seconds." (role="status"). Mutation buttons keep working (server answers 503 → per-action message above).
- **Reconnecting**: when the SSE stream has dropped (expose `dropped` from `useStream.ts` via a `useStreamStatus()` hook — frontend-only change): "Live updates paused — reconnecting. What you see may be out of date." Cleared on reopen (which already triggers refetch).
- **Claude paused**: in sidebar usage card (not a page banner) per §8.10 copy.
- **Action results**: transient success banner at top of `<main>` (role="status"), dismiss button, auto-clears on next navigation (no timer-based hide for errors).

---

## 9. Component States

Common rules: every focusable element shows the focus ring (§11). Disabled = 45% opacity is NOT used for text-bearing controls; use `--disabled-bg`/`--disabled-ink` tokens (contrast ≥ 3:1 for the label against its bg is acceptable for disabled per WCAG, but keep ≥ 4.5 where possible) and `cursor: not-allowed`.

| Component | default | hover | focus | active | disabled | loading | success | error | empty |
|---|---|---|---|---|---|---|---|---|---|
| Primary button (accent / ink) | per mockup | `--accent-hover` / ink 85% | ring | translateY(0), bg darker 1 step | disabled tokens | label → "…ing", spinner-free, `aria-busy` | n/a (page shows banner) | n/a | — |
| Secondary button | surface, border-strong | surface-2 | ring | border ink | disabled tokens | as primary | — | — | — |
| Danger button | `--failed-solid` bg, white | darker | ring | — | disabled tokens | "Cancelling…" | — | — | — |
| Nav link | ink-muted | surface-2 bg | ring | — | — | — | — | — | — |
| Nav link active | nav-active bg, ink, 600 | same | ring | — | — | — | — | — | — |
| Needs-you badge | hidden at 0 | — | — | — | — | hidden until first load | — | hidden | hidden |
| IdeaComposer | per mockup | — | box border accent + ring on textarea | — | while submitting | "Starting…" | navigates | alert under box | no projects → ConnectProjectCard |
| ProjectPicker | select | border ink-subtle | ring | — | while submitting | skeleton 40px | — | load error → "Couldn't load projects. Retry" | ConnectProjectCard |
| Usage meter | bar per %, accent; ≥75% `--waiting-solid`; 100% `--needs-solid` + "Full" | — | — (not focusable) | — | — | skeleton bars | — | "Usage unavailable" | 0/max with empty bar |
| Theme toggle | icon + "Dark theme" | surface-2 | ring | — | — | — | pressed state | — | — |
| StepProgress | segments per §7.2 | — | — | — | — | skeleton bar | all complete (pr_opened) | cancelled style | — |
| NowLine | per rules | — | — | — | — | skeleton line | — | "Status unavailable" if activity errored (rules 1,4–7 still apply) | — |
| NeedsYouCard | per variant | border darker | ring on buttons | — | buttons disabled while any action on the card is busy | "Sending…/Approving…" | removed + banner | inline alert in card | panel empty strip |
| ApproveDialog | facts list | — | autofocus "Not yet" | — | Approve disabled until facts known | "Checking what will be pushed…" then "Approving…" | closes + banner | alert in dialog | — |
| SendBackDialog | — | — | autofocus "Keep reviewing" | — | Send back disabled until notes | "Sending…" | closes + banner | alert | — |
| TaskCard | per mockup | border ink-subtle, title underline | ring on title link | — | — | skeleton card | finished: done pill | warning line | group hidden |
| ActivityFeed item | text | row surface-2 (if linked) | ring | — | — | 4 skeleton rows | — | "Couldn't load activity. Retry" | "No recent activity yet." |
| Chat composer | textarea + Send | — | ring | — | read-only stage → replaced | pending bubble "sending…" | bubble sent | alert, text restored | — |
| SpecPanel | draft | — | — | — | Lock disabled + hint | "Locking…" | navigate | alert in dialog | "No draft yet…" |
| SubtaskCard | per status | — | ring on Details/links | — | — | skeleton | done check | escalated border + pill | planning message |
| Timeline job row | collapsed | — | ring on Show output | — | — | running pill + elapsed | done pill | failed pill + summary | "Nothing has happened yet." |
| RunViewer | existing | — | — | — | — | "Loading output…" | output `<pre>` | alert + Retry | "No output recorded." |
| AgentCard | per state | — | ring on task link | — | — | skeleton | — | — | idle copy |
| CopyButton | "Copy" | surface-2 | ring | — | — | — | "Copied" 2 s | fallback select | — |

---

## 10. Responsive Design Rules

| Width | Shell | Home | Other pages |
|---|---|---|---|
| ≥ 1200 | Sidebar 248 px | Mockup layouts; active/activity row 2fr/1fr; needs-you grid 2 cols | Task detail 2 columns; Refinement chat + 400 px panel |
| 1024–1199 | Sidebar 232 px | Activity feed drops below Active tasks (flex-wrap per mockup) | Task detail 1 column (subtasks above timeline); Refinement panel 340 px |
| 768–1023 | Top bar 56 px: brand, Needs you icon button with badge, "Menu" button → NavDrawer (left, 280 px, modal) containing New idea, nav, usage, theme | main padding 24 px; How-it-works grid 2×2 | Refinement: tabs "Chat" / "Spec draft" (spec tab shows "Ready" dot + text when ready) |
| < 768 | same top bar; drawer full width | padding 16 px; hero h1 30 px; idea row stacks: textarea, select (full width), button (full width); needs-you grid 1 col; How it works 1 col | Cards 1 col; dialogs full-screen sheet (100vw, max-height 100dvh, actions sticky bottom); StepProgress sm shows segments + current label only ("Step 3 of 6 · Build") |

- No horizontal page scroll at 320 px. Long branch names/paths/SHAs wrap (`overflow-wrap: anywhere`); `<pre>` scrolls inside its box.
- Touch targets ≥ 44 px on < 1024 px (buttons min-height 44; mockup's 40 px card buttons become 44).

---

## 11. Visual Design Tokens

Defined as CSS custom properties on `:root[data-theme="light"]` (also `:root` default) and `:root[data-theme="dark"]`. Replace the current `prefers-color-scheme` block. All text pairs verified ≥ 4.5:1 (ratios listed).

### 11.1 Neutral & brand

| Token | Light | Dark | Use / contrast |
|---|---|---|---|
| `--ground` | #f6f6f3 | #111215 | page bg |
| `--surface` | #ffffff | #18191d | cards, sidebar |
| `--surface-2` | #f6f6f3 | #1f2025 | insets, now line, hover |
| `--border` | #e5e5df | #2a2c33 | card borders |
| `--border-strong` | #dcdcd4 | #3a3d46 | inputs, secondary buttons |
| `--divider` | #efefe9 | #24262c | list separators |
| `--ink` | #17181c | #ececef | body text (16.4 / 15.9) |
| `--ink-2` | #33363f | #d2d4da | now-line text |
| `--ink-muted` | #4a4d57 | #b4b7c0 | nav, secondary text (8.4 / 8.8) |
| `--ink-subtle` | #5c606b | #9a9ea9 | meta text (6.3 / 6.6) |
| `--ink-faint` | #6a6e79 | #9a9ea9 | timestamps (5.1 on white) |
| `--accent` | #3451c7 | #8fa2ff | links, active step (6.7 / 7.3) |
| `--accent-hover` | #22389a | #b3c0ff | |
| `--accent-solid` | #3451c7 | #8fa2ff | primary button bg |
| `--on-accent` | #ffffff | #0d0e12 | primary button text (6.7 / 8.1) |
| `--accent-soft` | #e8ecfb | #1c2140 | badge bg, owner bubble |
| `--nav-active` | #eef0f8 | #23283f | active nav bg |
| `--ink-button` | #17181c | #ececef | "Start refining" button bg |
| `--on-ink-button` | #ffffff | #17181c | |
| `--focus` | #3451c7 | #8fa2ff | 2 px ring + 2 px offset (≥ 3:1 non-text) |
| `--disabled-bg` / `--disabled-ink` | #ecece7 / #6a6e79 | #26272c / #8a8e99 | |
| `--scrim` | rgba(23,24,28,.45) | rgba(0,0,0,.6) | dialog backdrop |

### 11.2 Status semantics

Each status = text colour (`-ink`), soft background (`-bg`), solid (dots, bars, borders; ≥ 3:1 vs surface), glyph and label. Glyphs are inline SVG, `aria-hidden`; the label is always rendered text.

| Status | Glyph | Light ink / bg | Light solid | Dark ink / bg | Dark solid | Label |
|---|---|---|---|---|---|---|
| working | filled dot (pulses) | #1f6e49 / #e6f4ec (5.5) | #1f8a5b | #5fd39b / #12291e (8.3) | #3fbf80 | "Working" |
| queued | half-filled ring | #3d4fa0 / #e8ecfb (6.3) | #7d8fdc | #aab7ff / #1c2140 (8.2) | #7d8fdc | "Queued" |
| waiting | pause bars | #3b4556 / #edf0f4 (8.5) | #8b93a3 | #c3cad6 / #23272f (9.1) | #8b93a3 | "Waiting" |
| idle | hollow ring | #5c606b / #f1f1ee (5.6) | #b9bcc4 | #a9adb7 / #1f2025 (7.2) | #5a5e68 | "Idle" |
| needs-you | "!" in circle | #7a4600 / #fff8ec (7.4); body text #7a5a24 (6.0) | #c46a00 (borders/bars); text badges #9a5300 + white (5.8) | #f2b25c / #2a2010 (8.6) | #f2b25c; badge text #1a1206 (10.0) | "Needs you" |
| done | check | #155c3c / #e3f1e9 (6.9) | #155c3c | #7fd8a6 / #13281d (9.1) | #7fd8a6 | "Done" |
| failed | ✕ | #b42318 / #fdecea (5.8) | #d92d20 | #ff9d94 / #321614 (8.3) | #ff8a80 | "Failed" |
| escalated | triangle "!" | #6b4fa0 / #f1ecfa (5.6) | #7c5cc4 | #c9b2ff / #251d38 (8.6) | #a98bf0 | "Escalated" |

Lightness ordering of solids (light theme, dark→light): done < failed < escalated < working < needs-you < queued ≈ waiting < idle; working vs done differ in lightness (and glyph); queued vs waiting differ in hue *and* glyph and label. Panel border for Needs you: #f0d7a8 light / #4a3714 dark.
Mockup deviation (deliberate): white-on-#c46a00 badges (3.9:1) become white-on-#9a5300; #c46a00 is kept for non-text (borders, step segments).

### 11.3 Typography

Fonts self-hosted via `@fontsource/inter` (400/500/600/700), `@fontsource/space-grotesk` (500/600/700), `@fontsource/jetbrains-mono` (400/500) — no runtime requests to Google (local tool; offline). Fallbacks: `system-ui, sans-serif` / `ui-monospace, Menlo, monospace`. (Open question Q2.)

| Token | Family | Size/line | Weight | Use |
|---|---|---|---|---|
| `--t-display` | Space Grotesk | 42/1.12, −0.02em (mobile 30/1.15) | 700 | guided hero h1 |
| `--t-h1` | Space Grotesk | 28/1.2, −0.01em (mobile 24) | 600 | page h1 |
| `--t-brand` | Space Grotesk | 20/1 | 700 | sidebar brand |
| `--t-h2` | Inter | 17/1.3 | 600 | section headings |
| `--t-h3` | Inter | 15/1.35 | 600 | card titles |
| `--t-body` | Inter | 15/1.5 | 400 | body, inputs |
| `--t-body-lg` | Inter | 16/1.5 | 400 | hero textarea |
| `--t-ui` | Inter | 14/1.4 | 400/600 | nav, buttons |
| `--t-small` | Inter | 13/1.45 | 400 | meta, feed |
| `--t-micro` | Inter | 12/1.35 | 600–700 | badges, step labels, uppercase eyebrow (+0.08em) |
| `--t-mono` | JetBrains Mono | 13/1.4 | 400–500 | ids, SHAs, counts, times, paths |

Step labels use 12 px (mockup shows 11 px; raised for legibility). `Markdown` output: h3–h6 map to h3 token down to small-bold; code uses mono on surface-2.

### 11.4 Spacing, radii, elevation, motion

- Spacing (4-pt): `--s-1` 4, `--s-2` 8, `--s-3` 12, `--s-4` 16, `--s-5` 20, `--s-6` 24, `--s-7` 32, `--s-8` 40, `--s-9` 48. Mockup odd values (6, 10, 14, 18, 22, 28, 36) are allowed as literal values where matching the mockup exactly.
- Radii: `--r-xs` 6 (tags), `--r-sm` 8 (nav items, small buttons, inputs in cards), `--r-md` 10 (primary buttons, inputs), `--r-lg` 12 (inner cards, usage card), `--r-xl` 14 (cards), `--r-2xl` 16 (idea box, needs-you panel, dialogs), `--r-pill` 999.
- Elevation: `--e-0` none (border only, default for cards); `--e-1` `0 1px 2px rgba(20,20,20,.04), 0 8px 24px rgba(20,20,20,.04)` (idea box; hero uses .05); `--e-2` `0 16px 48px rgba(20,20,20,.18)` (dialogs, drawer). Dark: `--e-1` `0 1px 2px rgba(0,0,0,.4)`, `--e-2` `0 16px 48px rgba(0,0,0,.6)`; dark cards rely on borders.
- Motion: only the **working** glyph animates — opacity 1 → .45 → 1 and scale 1 → .85, 1.6 s ease-in-out infinite. No skeleton shimmer, no slide/fade transitions; hover/press colour changes are instant. Under `prefers-reduced-motion: reduce` the working glyph is static (and nothing else moves). Smooth scrolling only when reduced motion is off.

### 11.5 Icons
Inline SVG, 24 viewBox, stroke 2 (2.2–2.4 at 16 px), `currentColor`, `aria-hidden="true"`. Set: brand house (mockup), plus, home, inbox/alert, list, users, folder, sun/moon, arrow-right, external-link, chevron, copy, check, x, pause, alert-triangle, gear (system).

---

## 12. Accessibility Requirements

- **Landmarks**: `nav[aria-label="Main"]`, `main#main`, each page section `<section aria-labelledby>`. One `h1` per page; headings in order.
- **Keyboard**: everything reachable by Tab in visual order; no positive tabindex. Ctrl/Cmd+Enter submits idea box and chat (Enter inserts newline). Esc closes dialogs and drawer. `<details>` used for collapsibles (native keyboard). Timeline/RunViewer/Details toggles are `<button aria-expanded aria-controls>`.
- **Focus**: visible ring on all interactive elements (2 px `--focus` outline, 2 px offset; never removed). Route change → page h1. Dialog open → `[data-autofocus]` (always the safe/dismiss action); Tab trapped; close → focus returns to opener (existing `Dialog`). If the opener no longer exists (card removed after approve/answer), focus the nearest section heading. Drawer behaves as a modal dialog (`role="dialog" aria-modal aria-label="Menu"`).
- **Dialogs**: keep `Dialog` component semantics (`role="dialog"`, `aria-modal`, `aria-labelledby`). Busy dialogs ignore Esc and backdrop clicks. Errors inside dialogs are `role="alert"`.
- **Live regions**: one app-level visually hidden `aria-live="polite"` region owned by the shell. It announces only owner-relevant changes, coalesced to at most one message per 10 s: new needs-you items ("{Task} needs you: {variant label}"), a task reaching PR opened, a task failing/cancelled, SSE reconnecting/restored. The ActivityFeed list itself is NOT a live region. Action results use `role="status"` banners; action errors `role="alert"`. Typing indicator in Refinement is `role="status"`. New PO message in an open Refinement page is announced ("Product owner replied").
- **Status semantics**: StatusPill text is always present; glyphs `aria-hidden`. StepProgress = `<ol aria-label="Progress">` with each step `<li>` containing a visually-hidden state ("completed", "current", "needs you", "not started"), current has `aria-current="step"`.
- **Meters**: usage bars `role="meter"` with `aria-valuemin=0 aria-valuemax={max} aria-valuenow={n} aria-label="Claude runs this window"`; visible "n/max" text kept.
- **Forms**: every input has a visible `<label>` (compact idea bar uses the mockup's visible label; chat textarea label visually hidden but present). Errors linked via `aria-describedby`, `aria-invalid="true"`. Disabled-reason hints linked via `aria-describedby` (Lock, Approve).
- **Contrast**: all text ≥ 4.5:1 in both themes (§11); non-text indicators ≥ 3:1; focus ring ≥ 3:1 against both surface and ground.
- **Reduced motion**: §11.4.
- **Zoom**: works at 200% and 400% (320 CSS px) without loss of content.
- **Screen-reader names**: avatar = `aria-hidden` when the role name is adjacent text; otherwise `role="img" aria-label="{Role}"`. External PR link text "View pull request (opens in new tab)" (suffix visually hidden).

---

## 13. Edge Cases

### 13.1 Page state matrix

Loading = skeletons shaped like the final layout (static, `aria-busy="true"` on the region, visually-hidden "Loading {page}…"). Error = card "Couldn't load {thing}. {message}" + Retry button (role="alert"). Starting (503) = "Atrium is starting up — this page refreshes by itself." (existing auto-retry every 2 s kept in `useLive`). Stale data stays on screen during refetches (existing behaviour); a refetch error with data present shows a small inline "Couldn't refresh — showing last known data. Retry" line instead of replacing content.

| Page | Empty (what happens next / what's needed) |
|---|---|
| Home | Guided layout (§8.3). No projects: ConnectProjectCard. |
| Needs you | "Nothing needs you right now…" (§8.8) |
| Tasks | "No tasks yet. Describe an idea on Home to start one." + New idea |
| Task detail | 404 → "This task doesn't exist or was removed." + "All tasks" link |
| Refinement | empty transcript copy (§8.6); 404 as Task detail |
| Agents | never empty (11 roles); activity 503 → starting state; error → error card, page still shows role descriptions with state "Unknown" |
| Projects | ConnectProjectCard |
| Sidebar usage | loading skeleton; 503 "Starting…"; error "Usage unavailable" |

### 13.2 Scenarios
- **Decision invalidated/answered elsewhere while a dialog is open** → action returns 409 → alert in dialog; on close, list refetches and card disappears.
- **Approve with reviewedSha missing / branch null** → Approve disabled + alert (§8.8).
- **Stage changes while on Refinement** (locked from another tab) → composer replaced by read-only note; no navigation forced.
- **Task cancelled while viewing** → NowLine rule 6, Cancel button hidden, step bar cancelled style.
- **SSE drop** → banner; data refetched on reconnect (existing).
- **Very long titles** → 2-line clamp on cards with full title in the link's accessible name; h1 wraps fully.
- **Many needs-you items (>4)** → home shows 4 + "See all".
- **Many active tasks (>5)** → home shows 5 + link.
- **Multiple tasks for one role** → only the task in activity gets the working line (documented limitation).
- **Clock skew / future timestamps** → relative time floors at "now".
- **`prUrl` not http(s)** → link hidden (existing `safeUrl`).
- **Run output huge** → existing 20 000-char cap + "Show all".
- **localStorage unavailable** → theme light, defaults used, no errors (all access in try/catch).
- **Unknown event types/roles** → generic rendering (§7.2), never crash.
- **Malformed decision card** → existing `asEscalation` defaults ("Decision needed").
- **Project removed while selected** → 404 handling (§8.4).
- **Escalated subtask without an open decision** (decision answered, engine not yet updated) → pill shows "Escalated" without "Go to decision" link.

---

## 14. Developer Handoff Notes

### 14.1 Security constraints (must keep)
- Agent- or repo-originated text (messages, specs, summaries, PR title/body, decision cards, event payloads, run output) is rendered **only** via the existing `Markdown` component or as plain text. No `dangerouslySetInnerHTML`, no new Markdown/HTML library. Activity feed, excerpts, NowLine and event sentences are plain text. Run output stays plain text in `<pre>` (`RunViewer`).
- `api.ts` control-token handling is unchanged (token read once from the meta tag, sent only as `X-Atrium-Token` on POST, never logged or put in URLs/storage). Do not add new fetch paths outside `api.ts`.
- External links only via `safeUrl` (http/https), `target="_blank" rel="noopener noreferrer"`.
- The theme inline script in `index.html` must not read or touch the token meta and contains no interpolated data.
- localStorage keys allowed: `atrium.theme`, `atrium.lastProject`, `atrium.tasks.project`, `atrium.timeline.system`. Never store idea text, messages, or the token.

### 14.2 Implementation notes
- Replace `Header.tsx` with `Sidebar`; move its runner/activity reads into a shared `useShellData()` (one `useLive` each, shared via context) so pages do not duplicate requests.
- `useNeedsYou()` and `useActivity()` live in a context provider at the shell so the sidebar badge, Home, Needs you and NowLine stay consistent.
- Refetch on SSE: the existing `useLive` refetches on every event; add a 500 ms trailing debounce for the shell-level hooks (needs-you, activity, tasks) to avoid request storms.
- Split `DecisionCard.tsx` into variant components but keep `useAction` (double-submit guard) and the API calls/bodies exactly (`approve` with `{decisionId, reviewedSha}`; `sendBack` notes; `answerDecision`). ApproveDialog now stays open while busy (current code closes first).
- Keep `Dialog`, `Markdown`, `RunViewer` behaviour; restyle only.
- Fix the `Subtask.spec` type to `unknown` (server returns the parsed object) and add `tags?: string[]`.
- Existing tests mock `api.ts`; update selectors for renamed pages (`Inbox` → `NeedsYou`, `Board` → `Tasks`).

### 14.3 Acceptance criteria (testable)

**Shell**
- S1 Sidebar shows, in order: Atrium, New idea, Home, Needs you, Tasks, Agents, Projects, Claude usage, theme toggle; active route has `aria-current="page"`.
- S2 Needs you badge equals the number of needs-you items (decisions + lock + reply) and is hidden at 0.
- S3 Theme toggle switches `data-theme`, persists across reload; with no stored value the app renders light even when the OS is dark.
- S4 At 767 px the sidebar is replaced by a top bar; Menu opens a focus-trapped drawer; Esc closes it and returns focus to Menu.
- S5 Usage meters show `runsThisWindow/maxRunsPerWindow` and `runsThisWeek/maxRunsPerWeek` with `role="meter"`; a future `pausedUntil` shows the paused note.
- S6 Route change moves focus to the page h1; `/inbox` redirects to `/needs-you`, `/new` to `/?focus=idea`.
- S7 Activity 503 shows the "Atrium is starting up" banner; it disappears once activity loads.

**Home**
- H1 With no non-terminal tasks and no needs-you items, the guided layout renders (purpose h1, idea box, 4-step How it works with "You" at steps 1 and 4, two empty cards).
- H2 With ≥1 non-terminal task or needs-you item, the dashboard renders (compact idea bar, Needs you panel, Active tasks, Live activity, collapsed How Atrium works).
- H3 Switching layouts preserves typed idea text.
- H4 No projects → ConnectProjectCard with the exact `CLI_REGISTER` command and Copy; no idea form rendered.
- H5 Submitting creates the task with `{projectId, title, idea}` (title = derived or edited), shows "Starting…", disables fields, navigates to `/tasks/{id}/refine`; on error the draft is kept and an alert shows.
- H6 Each active task card shows the 6-step bar with the correct current step and a NowLine ending in an owner sentence.
- H7 Approve card "Review & approve" opens ApproveDialog without leaving Home; problem card "Retry" answers with the retry option.
- H8 Activity feed shows ≤ 8 plain-text items newest first, and prepends a new item when an SSE event of a listed type arrives.
- H9 Landing on `/` with open decisions does not redirect.

**Refinement**
- R1 PO messages render via `Markdown`, owner messages as plain text, aligned left/right with names.
- R2 Typing indicator reflects PO activity (working/queued/waiting) for this task.
- R3 Lock is disabled with a hint until `readyToLock`; when ready, the ready banner and enabled "Lock spec…" appear.
- R4 Lock opens a confirm dialog (autofocus "Keep refining"); confirming calls `lock`, navigates to Task detail and shows the "Spec locked…" banner; 409 shows an error in the dialog.
- R5 When stage ≠ refining the composer is replaced by the read-only note.
- R6 At < 1024 px, Chat / Spec draft tabs are shown and the spec tab indicates "Ready".

**Task detail**
- T1 Header shows title, project, branch, 6-step progress with sub-label, NowLine; PR link only for http(s) `prUrl`; Cancel hidden for pr_opened/cancelled.
- T2 Subtask cards show key, title, area/tags, status pill, current holder role (derived), step chips, "Rework loops: n"; escalated cards have the escalated border and label.
- T3 Timeline groups start/finish of the same `jobId` into one row with avatar initials and duration; running rows show elapsed time.
- T4 "Show output" loads the run via `getRun` and renders plain text.
- T5 System events are hidden by default and appear when the toggle is on (persisted).
- T6 Cancel requires confirmation and shows the success banner.

**Needs you**
- N1 Groups render in order Approve release, Decisions, Problems, Your turn in refinement, each with counts; empty state copy shown at 0.
- N2 ApproveDialog shows task title, branch, reviewed SHA (7 chars), PR title and PR body; Approve is disabled while loading or when branch/SHA is missing; approve sends `{decisionId, reviewedSha}` (40-hex).
- N3 Send back cannot be submitted with empty notes; success shows "Sent back…".
- N4 Engine-error cards show Retry and Cancel task (with confirm) and no free-text field; escalations show options + free text.
- N5 `#d-{id}` scrolls to and focuses that card.

**Tasks**
- K1 Tasks are grouped by stage in pipeline order; empty groups hidden; Finished and Cancelled collapsed.
- K2 Each card shows progress bar, current agent (if any) and NowLine; refining cards link to the refine page.
- K3 Project filter appears only with > 1 project.

**Agents**
- A1 Exactly 11 role cards in ROLES order, each with display name, initials, description, state pill.
- A2 Working cards show the linked task and "for {time}"; waiting cards show reason text and "until HH:MM" when `notBefore` exists.
- A3 Summary sentence counts match `counts`.

**Projects**
- P1 Each project shows name, path, GitHub repo when set, and "Start an idea here" which opens Home with the project preselected and the idea box focused.
- P2 Registration help with Copy is always visible; empty state shows only ConnectProjectCard.

**Cross-cutting**
- X1 Every page has loading skeleton, error-with-Retry, 503 starting, and empty states as in §13.1.
- X2 axe-core reports no violations on each page in both themes; all text pairs ≥ 4.5:1.
- X3 With `prefers-reduced-motion: reduce`, no element animates; otherwise only working glyphs animate.
- X4 No `dangerouslySetInnerHTML` in `src/web`; `api.ts` token code unchanged (diff check).
- X5 No horizontal scroll at 320 px on any page.

### 14.4 API additions needed
None required — every element above is built from existing endpoints. Two optional fields would remove client-side guesses:
1. `subtasks[].currentRole: string | null` on `GET /api/tasks/:id` — replaces the client mirror of `pipelines/sdlc.json` step resolution (§7.2). Recommended.
2. `guardrails.windowHours: number` on `GET /api/agents/activity` — lets the meter say "This 5h window" (mockup). Until supplied, the label is "This window".

### 14.5 Suggested implementation order
1. Tokens (§11) in `styles.css`, fonts, theme script + toggle; `roles.ts`, stage/step mapping, StatusPill, RoleAvatar, StepProgress, PageState, Banner.
2. App shell: Sidebar, mobile top bar + drawer, UsageMeters, routes/redirects, focus-on-route-change, shell data context (`useActivity`, `useNeedsYou`, stream status), live announcer.
3. Needs you page + split DecisionCard variants + ApproveDialog/SendBackDialog (highest-risk owner flow first).
4. Home (IdeaComposer, ConnectProjectCard, both layouts, NowLine, TaskCard, ActivityFeed).
5. Refinement.
6. Task detail (SubtaskCard, TimelineList).
7. Tasks, Agents, Projects.
8. Responsive pass, accessibility pass (axe, keyboard walk-through, both themes), test updates.

### 14.6 Open questions for the owner
- Q1 Task title: the mockups show only an idea box. Default in this spec: auto-derive the title from the idea's first line with an "Edit" link. Alternative: an explicit title field.
- Q2 Fonts: default in this spec: add three `@fontsource` packages (self-hosted, works offline). Alternative: Google Fonts link (external request on each load) or system fonts only.
