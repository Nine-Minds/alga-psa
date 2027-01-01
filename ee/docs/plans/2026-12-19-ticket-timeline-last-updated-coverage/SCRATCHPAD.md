# Scratchpad

## Facts from reading the code (origin/main 52a34a649a, 2026-12-19)

- Reproducing case: a ticket whose `attributes.watch_list[].created_at` equals `tickets.updated_at`, with no comment or audit row at that time.
- `ticketUpdateStamp` (`shared/lib/tickets/ticketUpdateStamp.ts`) carries the `LEVERAGE: pattern ticket-update-stamp` marker. Several writers set `updated_at` without the helper (workflow ticket close, Teams), so grep for both.
- `buildCuratedTicketDiffWithLabels` defines a `contact` label map but never fills it.
- Watcher writes publish TICKET_UPDATED with empty `changes`. Keep that: the email subscriber skips updates with no changes.
- b4271fff6c made watcher no-ops stop touching `updated_at`. Do not regress it.
- `writeTicketActivity` turns an API actor into a service principal, and records the act-as principal, from the actor it is given.

## Existing tests to extend

- `server/src/test/integration/ticketWatchers.integration.test.ts`
- `server/src/test/integration/ticketActivityLog.integration.test.ts`
- `server/src/test/unit/ticketActivityCuratedDiff.test.ts`
- `packages/tickets/src/components/ticket/bento/BentoTimelineTile.*.test.tsx`

## Not verified by running

The table in the PRD comes from reading the code, not from exercising each path. Check the Teams writes and the `TicketModel.updateTicket` callers before changing them.

## Repair round 2 notes

- `releaseSeatTicketOnMove` used to stamp with a JS-clock `new Date()`, which drifted from the move's own stamp; it now leaves the stamp to the write that moved the ticket.
- Bundle stamping sites and how each is covered: see the PR description table. Reopen (`ticketBundleUtils` master reopen) and apply-resolution close already write REOPENED/CLOSED at the same stamp.
- `TicketModel.updateTicket` now defaults the entry's `occurredAt` to the row's `updated_at`; before, the ITIL/workflow entry was written a few ms after the stamp.
- The ITIL-enabled board fixture already exists: `server/src/test/integration/fixtures/itilSecondBoardFixture.ts`.


## Repair round 4 notes

- F001–F017 and T001–T009 were checked against the code and their tests and are now marked implemented; nothing is left false.
- `tickets.close` no longer overrides `occurredAt`; the entry takes the DB stamp. The seat handoff stamps once with `ticketUpdateStamp` and records the entry at the returned `updated_at`.
- `removeTeamFromTicketCore` takes `options.stamp` (default true) and `dropTicketTeamOnUnassignment` a trailing `stamp` parameter; with `false` they clear the team and resources without writing `updated_at`/`updated_by`. The caller owns the stamp and the entry.
- User deactivation writes each ticket through `applyTicketPatch` with `settle` dropping the team, so assignee, status/closed and team are one entry. Reassign keeps the team (the drop only happens when the new assignee is null); that is unchanged.

- 2026-12-20: Reviewer decision: automated changes do not delay auto-close. The auto-close audit max skips system/workflow actors, workflow source, inbound webhook rows, bundle propagation rows and time-entry auto-assign rows through `automatedTicketActivitySql`. Kept counting: Teams status/assign (a person acting), co-managed seat handoff and user deactivation (user actor, ui source). Left alone: comment counting, and the status timer (`ticketStatusAge.ts`), which still counts webhook, bundle-propagation and auto-assign rows.
