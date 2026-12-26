# Explain response and resolution deadlines on the ticket

## Problem

Technicians investigating an unexpected breach need to see which clock ran, which policy applied and what changed during the ticket. The visible due date alone cannot explain an old warning.

## Product behavior

Add a read-only detail view on either clock. Show the policy, target, timezone, business hours, start, recorded due date, response or resolution, and pause/resume intervals. Show source events in chronological order. Capture effective calculation inputs for new clocks using existing evidence where available. Explicitly label missing historical evidence and discrepancies between recorded ticket state and worker events.

## Integration and release

Start from sla_started and response/pause audit events, the persisted ticket fields, the SLA status components and the schedule passed to the worker. Recovering evidence must respect tenant and ticket visibility.

Can ship independently of corrected arithmetic. This view explains the recorded decision and supplies a reusable evidence model for preview.

## Acceptance criteria

- Expose a ticket-scoped account of each phase using the inputs effective when it ran.
- Render local times, pauses, resumes and outcomes in a readable clock detail view.
- Handle legacy tickets and enforce existing ticket read access.
