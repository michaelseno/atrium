# Implementation Plan — Dashboard Revamp

## 1. Feature Overview
Replace the header + kanban UI with the sidebar shell, guided/dashboard Home, and the restyled Needs you, Tasks,
Task detail, Refinement, Agents and Projects pages defined in `docs/uiux/2026-11-28-dashboard-revamp-spec.md`.

## 2. Technical Scope
Frontend only (`src/web/**`, `tests/web/**`, `package.json` for three `@fontsource` packages). No server, API or
data-model changes. The spec's optional API fields (§14.4) are out of scope; client fallbacks are used
(`subtaskSteps()` mirror of `pipelines/sdlc.json`, meter label "This window").

## 3. UI/UX Inputs
- Spec (binding): `docs/uiux/2026-11-28-dashboard-revamp-spec.md`; Q1 = derived title + Edit, Q2 = @fontsource.
- Mockups: `docs/uiux/mockups/CombinedActive.dc.html`, `CombinedFirst.dc.html`.

## 4. Files Expected to Change
- Foundation: `styles.css` (tokens), `index.html` (theme script), `main.tsx` (fonts), `format.ts`, new `roles.ts`,
  `storage.ts`, `useStream.ts` (debounce option, stream status).
- Shell: `App.tsx`, `shell/*` (data context, announcer, banners, sidebar, top bar/drawer, usage, theme).
- Components: StatusPill, RoleAvatar, StepProgress, PageState, PageTitle, Banner, CopyButton, ConfirmDialog,
  NowLine, TaskCard, ActivityFeed, IdeaComposer, ConnectProjectCard, NeedsYouCard (+ Approve/SendBack dialogs),
  SubtaskCard, TimelineList. Removed: Header, Async, DecisionCard, Timeline.
- Pages: Home (new), NeedsYou (was Inbox), Tasks (was Board), TaskDetail, Refinement, Agents (new), Projects;
  NewIdea and Board/Inbox removed (routes redirect).

## 5. Dependencies / Constraints
- `api.ts` token handling unchanged; agent text only via `Markdown` or plain text; no `dangerouslySetInnerHTML`.
- Plain CSS; light default, `atrium.theme` in localStorage.

## 6. Assumptions
- NowLine rule-1 action is a link to the card's destination (Needs you anchor or refine page) rather than
  re-hosting dialogs inside the status line (documented in the report).
- Dashboard Home has a visually hidden h1 "Home" (one h1 per page; mockup shows none).

## 7. Validation Plan
`npm test` (server, e2e, web), `npm run typecheck`, `npx vite build`; behaviour tests per acceptance criterion in
`tests/web/**`.
