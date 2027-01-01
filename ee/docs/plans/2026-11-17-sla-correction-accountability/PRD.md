# Authorize and audit SLA corrections

## Problem

Service managers need a scoped way to correct an SLA and technicians need to understand why a prior alert and the present outcome differ.

## Product behavior

Introduce a dedicated correction permission combined with ticket access. Provide an append-only correction record that participates in the ticket transaction, including actor, reason, phase, time, prior and corrected values, and a stable operation identifier. Surface corrections in ticket history next to the original SLA events. This card supplies the guard and audit integration for the later apply action.

## Integration and release

Inspect ticket permission checks, SLA audit log, ticket history and existing correction or idempotency patterns. Reuse current tenant-scoped persistence and make any migration additive. Capture only data relevant to the correction.

Can land independently. The later apply card enforces the guard and writes the record atomically with the ticket update.

## Acceptance criteria

- Define a dedicated SLA correction permission and server-side ticket-scoped guard.
- Record the reason, actor, phase and before/after values atomically and once per correction.
- Show corrections and original events together in ticket history.
