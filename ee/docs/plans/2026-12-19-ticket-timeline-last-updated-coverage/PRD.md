# Ticket timeline: explain every change that moves "Last Updated"

## Problem

A ticket's "last updated" time, and the Last Activity column built on it, can move while the activity timeline shows nothing new. A technician who sorts by recent activity opens the ticket and cannot tell what happened or who did it.

The reported case was a contact added to a ticket's watch list. `ticketWatcherService` stamps `updated_at` / `updated_by`, but no watcher path writes a `ticket_audit_logs` row.

The same shape exists elsewhere: the stamp and the timeline entry are two separate decisions, made by hand in every writer.

## Goal

If a change stamps a ticket, the timeline says who changed what. If a write is only bookkeeping, it does neither.

## Non-goals

- Backfilling entries for past changes.
- Any client portal change, including its own "Last Updated" display (tracked in alga-2026-0003326).
- Showing the Last Activity column by default.
- New emails, notifications or workflow events.
- Moving the large save paths onto a single ticket writer. This plan builds that writer for the small callers; the `ticket-update-stamp` marker stays for the rest.

## What was found (origin/main 52a34a649a)

| Writer | Today |
| --- | --- |
| `shared/services/tickets/ticketWatcherService.ts` (UI, REST, inbound email) | Stamps, no entry |
| `optimizedTicketActions.ts` and `TicketService.ts` saves | Entry only when a `CURATED_TICKET_FIELDS` field changed. Description, location and ITIL impact/urgency are not in that list |
| `ticketActions.ts` `updateTicket` | Writes an entry for any change, but its own hand-built diff has no labels and omits location, so the entry can be empty |
| `activityStatusActions.ts` (My Activities) | Stamps five kinds of write, no entry, including status changes |
| `processRmmAlertEvent.ts`, Huntress incident and escalation processors | Close the ticket, no entry |
| Workflow `contacts.assign_to_ticket`, `clients.assign_to_ticket`, ticket close | Stamp, no entry in the ticket timeline |
| `TicketModel.updateTicket` callers: workflow field update and assign, inbound webhook update, asset maintenance assignment | No entry written by the model or seen at these callers |
| `teamsPsaData.ts` (Teams) | Sets `updated_at` / `updated_by` directly; check each write |
| `inboundEmbeddedImageUrlRewrite.ts` | Stamps when it only swaps `cid:` image links for served URLs |

There is also a rendering bug that the new fields would hit. In the grid timeline, `describeSystemEntry` treats a missing `newLabel` as "cleared". Title, due date, URL and response state never get labels, and contact labels are never resolved, so setting any of them reads "cleared title", "cleared contact" and so on.

## Design

### 1. One place decides what an update entry says

Add `recordTicketUpdateActivity` in `shared/lib/ticketActivity`. Given the ticket before, the patch, the actor and the source, it builds the curated diff with labels, picks the event type (status changed, closed, reopened, priority changed, assigned, unassigned, board moved, response state changed, updated), writes one row, and writes nothing when no meaningful field changed. The UI save, the REST save and `updateTicket` replace their own copies of this logic with it. Existing `details` (for example the notification-suppression note) pass through.

### 2. Small writers use one call

Add `applyTicketPatch(trx, { tenant, ticketId, patch, actor, source })` beside it: lock and read the ticket, update it with the stamp and the status clock patch, then call `recordTicketUpdateActivity`. My Activities, RMM, Huntress, Teams and the workflow contact, client and close actions move to it. Their existing transition events, permission checks and seat or resource handling stay as they are.

`TicketModel.updateTicket` takes an activity context (actor and source) and records the entry itself. Every caller must supply it. Audit its callers first so that none writes two entries.

### 3. More fields

Add `location_id`, `itil_impact`, `itil_urgency` and `description` to the curated fields.

- Location shows its name. If it has no name, use its address, never the ID.
- Description lives in `attributes.description`. Compare that value only, and store that it changed without the old or new text. The timeline reads "Dana edited the description".
- Other keys in `attributes` stay out. In particular `watch_list`, which is a mirror.

### 4. Watcher events

Add `TICKET_WATCHER_ADDED`, `TICKET_WATCHER_PAUSED`, `TICKET_WATCHER_RESUMED` and `TICKET_WATCHER_REMOVED`. `ticketWatcherService` writes them from the before/after difference it already computes in `finish`, in the same transaction, one row per watcher. The row keeps the watcher's name and email as they were then.

- Callers pass the actor and source: UI user, API user (including the act-as principal), or inbound email.
- No entry for no-op writes or mirror repairs.
- No entry for watchers seeded while a ticket is being created. They are part of the ticket's creation.
- Only changes to whether someone is watching count. Filling in a missing name or entity on an existing watcher leaves no entry and should not stamp.

### 5. Bookkeeping stops stamping

`inboundEmbeddedImageUrlRewrite` no longer stamps the ticket. The helper's own comment already rules out bookkeeping writes.

### 6. Rendering

Both timelines (`BentoTimelineTile` and `TicketActivityTimeline`) get wording for the watcher events and new fields. Fix the "cleared" wording: say "cleared" only when the new value is empty, show the value for plain fields, format dates, and resolve contact names. A changed field with no safe text reads "changed {field}". Never print a raw ID. Add strings for every locale and regenerate the pseudo-locales.

## Effects on other readers of the activity log

`ticket_audit_logs` is not only a timeline. New rows reach these features:

| Reader | Decision |
| --- | --- |
| Auto-close inactivity clock | Watcher events do not count (`NON_ACTIVITY_AUDIT_EVENTS`). **Decision (2026-12-20): automated changes do not delay auto-close** either, so busy integrations cannot hold tickets open. They keep their timeline entries but are skipped by the inactivity max: actor `system` or `workflow` or source `workflow` (Huntress, RMM, workflow actions, system bundle propagation), inbound webhook updates (`details.inbound_webhook_slug`), bundle propagation to children (`details.bundle_propagation`), and time-entry auto-assign (`details.trigger = 'time_entry_auto_assign'`). People and contacts count, including REST/MCP edits by people. One predicate, `automatedTicketActivitySql` in `shared/lib/ticketActivity/types.ts`. Comments are unchanged |
| Workflow "ticket in status for N days" | Same: exclude watcher events |
| Suggested time entries | Same: managing watchers is not billable work |
| Co-managed trial milestone | No change needed. Its function has a fixed list that leaves watcher events out |

Define the watcher-event list once and have all three readers use it.

Consequence to accept: a status change made in My Activities, and an edit to only the description or location, will now count as activity for these features, the same as other edits from the ticket screen.

## Data

No migration. `event_type` is a free string of up to 64 characters and `changes` / `details` are JSON.

## Edition

All of this is core ticketing and stays in CE. Only the existing Huntress and Teams files under `ee/` change, to call the shared helper.

## Acceptance

1. Adding, pausing, resuming and removing a watcher each leaves one entry with the right person, from the ticket screen and from the REST API.
2. Editing only the description, only the location, or only ITIL impact or urgency leaves one entry. The description text appears nowhere in the log.
3. Changing status from My Activities, and closing from RMM, Huntress or a workflow, leaves one entry.
4. Repeating a watcher add that changes nothing leaves no entry and does not move "last updated".
5. Changing a title, due date or contact no longer reads "cleared".
6. No path that logged an entry before now logs two.
7. Adding a watcher does not delay auto-close, reset "in status for N days", or suggest a time entry.

### 6. Seat release and bundle moves (repair round 2)

Two stamping writers were first left as known gaps. Both now follow the rule: every change that moves `tickets.updated_at` leaves exactly one readable, internal-only entry whose `occurred_at` is that stamp.

- **Seat release.** `releaseSeatTicketOnMove` clears `assigned_to` and `assigned_team_id` when a client or board move strands a seat technician. It no longer stamps (the move already did) and the cleared columns join the move's own entry. The three ticket saves and `TicketModel.updateTicket` patch their `updateData` (including after the late release that follows team resolution). The workflow `clients.assign_to_ticket` passes a `settle` hook to `applyTicketPatch`, which runs after the write and returns the cleared columns, so the client change and the cleared technician read as one entry. The entry names the assignee by first name.
- **Bundle moves.** `master_ticket_id` is a curated field, labelled by ticket number. `recordBundleMembershipChanges` writes one `TICKET_BUNDLE_MEMBERSHIP_CHANGED` entry per stamped ticket: added to the bundle under T…, removed from the bundle (was under T…), made the bundle master (promotion), or bundle master changed from T… to T…. Attaching children keeps `TICKET_BUNDLE_CHILD_ADDED` on the child and adds the same master change to it. Bundle status propagation writes one entry per stamped child (closed, reopened, status changed) and no longer stamps a child it would not change. Writes that stamp only because an entry is already written (master reopen, apply-resolution close) say so in a comment.

### 7. `applyTicketPatch` does not stamp a no-op

It compares the patch with the locked row, using the curated diff's normalization. Nothing changes: no write, no stamp, no entry (`unchanged: true`, `after` is `before`, `auditId` null). Columns change but none is curated (bookkeeping): the columns are written without the stamp and a warning is logged, so Last Updated never moves silently. Otherwise stamp and entry are written together. Callers keep their events; none fires a new one on a no-op.

