# Implementation notes

Start from sla_started and response/pause audit events, the persisted ticket fields, the SLA status components and the schedule passed to the worker. Recovering evidence must respect tenant and ticket visibility.

Can ship independently of corrected arithmetic. This view explains the recorded decision and supplies a reusable evidence model for preview.

## Draft implementation (2026-12-01)

### Decisions

- **Evidence model**: `shared/lib/sla/slaDeadlineExplanation.ts`. Pure, no DB or i18n. `buildSlaDeadlineExplanation({ ticket, auditRows, currentPolicy, now })` returns per-phase accounts (inputs, deadlines, outcome, pauses, due changes), the ordered source events, gaps and discrepancies. Lives in `shared` so `packages/sla` (capture, future preview) and `packages/tickets` (view) can both use it; `packages/tickets` does not depend on `packages/sla`.
- **Capture, no migration**: `event_data.effective_inputs` (versioned snapshot) is added to `sla_started`, `priority_changed` and `sla_policy_changed` in `packages/sla/src/services/slaService.ts`. It holds policy id/name, priority, both targets, the instant calculated from, pause minutes applied and the full schedule (timezone, entries, holidays). Additive jsonb only; deadline arithmetic, backend actions and the Temporal workflow are untouched.
- **Never recompute**: the builder is not given the live policy or schedule. Today's policy name is returned separately as `currentPolicy` and rendered as labelled context.
- **Inputs per phase**: the last deadline-calculating event that touched the phase. A priority change after the first response leaves the response clock on its original inputs (matching `handlePriorityChange`, which skips completed phases).
- **Gaps** (`SlaEvidenceGap`): `no_audit_events`, `start_event_missing`, `policy_name_not_recorded`, `target_not_recorded`, `schedule_not_recorded`, `pause_history_missing`.
- **Discrepancies** (`SlaDiscrepancy`): `due_mismatch` (start/recalculated deadline plus resume shifts vs the ticket, 60s tolerance), `outcome_mismatch`, `worker_outcome_mismatch` (`sla_response_completed` / `sla_resolution_completed`), `policy_mismatch`, `pause_open_in_events_only`, `pause_on_ticket_only`, `pause_total_mismatch`.
- **Read path**: `getTicketSlaDeadlineExplanation` in `packages/tickets/src/actions/ticketBentoActions.ts`. Internal users only, `ticket:read`, tenant-scoped ticket lookup, then `authorizeTicketRecordAccess` (per-record policy). Exposed as `tiles.getTicketSlaDeadlineExplanation` on the ticket data source; the co-managed shared source resolves `null` so policy, targets and business hours stay with the owning tenant.
- **View**: `packages/tickets/src/components/ticket/bento/SlaClockDetailDialog.tsx`, opened from either row of `SlaClocksTile`. Times use the recorded schedule timezone, else the browser's, and the view says which. Strings: `features/tickets` → `bento.sla.detail.*` in every locale.

### Test mapping

- T001: `packages/sla/src/services/__tests__/slaDeadlineEvidenceCapture.test.ts` (start, edit policy and schedule, account unchanged); `shared/lib/sla/__tests__/slaDeadlineExplanation.test.ts`; DB suite below.
- T002: `shared/lib/sla/__tests__/slaDeadlineExplanation.test.ts` and `packages/tickets/src/components/ticket/bento/SlaClockDetailDialog.test.tsx` (met response and paused resolution on one ticket, rendered in Australia/Sydney).
- T003: legacy gaps in the two suites above; access in `packages/tickets/src/actions/ticketBentoActions.slaDeadlineExplanation.authorization.test.ts` (mocked DB) and `server/src/test/infrastructure/tickets/ticketSlaDeadlineExplanation.test.ts` (real schema).

### Known limits

- The DB-backed suite has not been executed: this worktree's `.env.localtest` points at a Postgres on port 5472 that is not running, so it skips. It needs a run where a test database is reachable.
- The view has not been seen in a browser (the app server was deliberately down for this step).
- Legacy `sla_started` events never recorded the schedule or timezone; those clocks show the gap permanently. No backfill was attempted, by design.
- A ticket whose policy has no target for its priority gets no `sla_started` event today (existing behaviour), so it shows `start_event_missing`.
- Threshold and breach notifications appear in the event list as `notification_sent`; they are not yet correlated against the deadline in force when they fired.
- Sibling ticket tile reads (`getTicketSlaPolicyName` and friends) still use only the coarse `ticket:read` check; that was left alone as out of scope.

