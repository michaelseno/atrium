# Implementation Plan

## 1. Feature Overview

Preserve a Claude subscription pause when in-flight jobs finish out of order, and resume with one eligible job after the cooldown.

## 2. Technical Scope

Advance a persisted generation on every accepted limit result and keep the latest effective deadline. Apply successful CLI results only to the pause generation observed at dispatch. During recovery from a pause, allow one job at a time until CLI success clears it.

## 3. Source Inputs

- Approved subscription pause ordering scope.
- [Atrium workflow and expansion proposal](../product/2026-11-28-atrium-workflow-and-expansion-proposal.md), section 4.
- Existing scheduler, persistence and runner status route.

## 4. API Contracts Affected

No API contract changes.

## 5. Data Models / Storage Affected

Add an internal generation column to `runner_state`. Initialize existing rows to generation zero while preserving their deadline and backoff level.

## 6. Files Expected to Change

- Scheduler and runner state repository.
- Runner state row type and SQLite migration.
- Scheduler and repository tests.

## 7. Security / Authorization Considerations

Preserve the configured runner, authorization and credential handling. Use SQLite bound parameters for the deadline and generation.

## 8. Dependencies / Constraints

Use the existing SQLite connection and singleton scheduler. Count probes through existing usage guardrails.

## 9. Assumptions

The existing runner key identifies the current single subscription pool. A successful CLI call signals pool availability even when its output fails application parsing.

## 10. Validation Plan

Use a fake clock and scripted runner to verify out-of-order success, overlapping limit deadlines, single-probe recovery and database reopening. Run scheduler, database and API tests plus TypeScript checking.
