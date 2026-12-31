# Implementation notes

Inspect ticket permission checks, SLA audit log, ticket history and existing correction or idempotency patterns. Reuse current tenant-scoped persistence and make any migration additive. Capture only data relevant to the correction.

Can land independently. The later apply card enforces the guard and writes the record atomically with the ticket update.

## Decisions (draft implementation, 2026-12-01)

- **Permission:** `ticket:correct_sla` in the permission catalog, PSA only, alongside `ticket:close_override`. Default grants: MSP `Admin` and the legacy `Manager` role. The product no longer creates `Manager`, so on newer tenants only Admin holds it until an admin grants it to a role.
- **Guard:** `authorizeTicketSlaCorrection` in `packages/authorization/src/slaCorrectionAuthorization.ts`. Requires an MSP principal, `ticket:correct_sla`, `ticket:update`, and record-level `update` access to the ticket. A ticket outside the actor's scope reads as `Ticket not found`.
- **Record:** appended to the existing `sla_audit_log` as `sla_corrected` rather than a new table, so tenant scoping, tenant deletion and detach-on-ticket-delete already apply and the correction sits beside the events it explains. `operation_id` plus a partial unique index on `(tenant, ticket_id, operation_id)` gives once-per-operation in the database.
- **Append-only** is enforced by the API (no update or delete path), not by a trigger: Citus rejects triggers on distributed tables, and ticket deletion already detaches `sla_audit_log` rows by update.
- **History:** `buildUnifiedTicketTimeline(..., { includeSlaEvents: true })` merges `notification_sent`, `response_recorded`, `resolution_recorded` and `sla_corrected` into the ticket timeline. Other SLA lifecycle events (start, pause, resume, escalation) stay out. Shown to MSP staff only; co-managed seat technicians do not receive them. The SLA clock detail dialog withholds corrections from seat technicians by the same server-side rule. Who sees corrections, and which roles hold `ticket:correct_sla` by default, are pending a product decision; this is the interim behaviour.
- **Not in this card:** the apply action that changes the ticket's SLA fields. It should call the guard and `recordSlaCorrection` in one transaction and pass a stable `operationId`.
- **Tests:** DB-backed, in `server/src/test/integration/sla/slaCorrection*.integration.test.ts`. They need a private Postgres on 127.0.0.1:5472 (see `.env.localtest`).
