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
