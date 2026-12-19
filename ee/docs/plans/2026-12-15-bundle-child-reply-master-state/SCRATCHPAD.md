# Scratchpad — Bundled Child Reply Master Response State and Grid Visibility

- Reference ticket: `alga-2026-0003616`
- Date: `2026-12-15`

## Decisions & Rationale

1. **`sync_updates` mode only for master `response_state` propagation**
   - In `sync_updates` mode (default), technicians work from the master ticket, child workflow fields (`status_id`, `assigned_to`, `priority_id`) are locked (`packages/tickets/src/lib/bundleWorkflowLock.ts`), children are hidden in collapsed list view, and the master drives SLA timers. Leaving the master in `awaiting_client` causes missed replies and permanently paused SLA timers.
   - In `link_only` mode, children manage their own workflow and communication independently; master replies do not mirror to children. Mutating the master's `response_state` would unpause the master's SLA, trigger master webhooks/automations, and mislead the master's assignee into replying on the master when the reply won't reach the child requester.
   - Read-only timeline visibility (`aggregatedChildClientComments`) applies to **both** bundle modes so context is always visible on the master without duplicating comments or breaking child email threading.

2. **Closed-master edge case + inbound email reopen wiring**
   - Closed tickets keep `response_state = null`. A client reply on a child must never write `awaiting_internal` onto a closed master when `reopen_on_child_reply` is false.
   - When `reopen_on_child_reply` is true, the master must be reopened **before** evaluating master `response_state`, so the now-open master gets `awaiting_internal`.
   - Currently `createCommentFromEmail` (`shared/workflow/actions/emailWorkflowActions.ts`) does not call `maybeReopenBundleMasterFromChildReply` at all, and the other comment paths (`client-tickets.ts`, `TicketService.ts`, `optimizedTicketActions.ts`, `commentActions.ts`) call `applyCommentResponseState` *before* `maybeReopenBundleMasterFromChildReply`.
   - Because `shared/` cannot import `@alga-psa/tickets` without a circular dependency, the shared reopen helper should live in `shared/lib/tickets/` with `packages/tickets/src/actions/ticketBundleUtils.ts` delegating/re-exporting it.

3. **Return-trip symmetry (`mirrorCommentToChild`)**
   - `mirrorCommentToChild` (`packages/tickets/src/actions/ticketBundleUtils.ts`) currently inserts mirrored comments directly into `comment_threads` / `comments` without calling `applyCommentResponseState` on the child.
   - Without syncing `awaiting_client` back down to open children, children stay stuck in `awaiting_internal` in expanded/individual views after the tech responds from the master.
   - Guard against setting `awaiting_client` on closed children (or during resolution/closure propagation).

## Key Code Locations

- `shared/lib/tickets/responseState.ts` — `applyCommentResponseState` (lines 218–262), `isResponseStateTrackingEnabled`, `announcerFor`, `buildResponseStateChangedPayload`
- `shared/workflow/actions/emailWorkflowActions.ts` — `createCommentFromEmail` (lines 1585–1760; calls `applyCommentResponseState` at line 1713 with `announce: announcerFor(eventPublisher)`)
- `packages/tickets/src/actions/ticketBundleUtils.ts` — `reopenBundleMasterOnly` (line 202), `maybeReopenBundleMasterFromChildReply` (line 264), `mirrorCommentToChild` (line 349)
- `packages/tickets/src/lib/bundleWorkflowLock.ts` — `effectiveBundleMode` (missing/null mode => `link_only`)
- `packages/tickets/src/actions/optimizedTicketActions.ts` — `getTicketDetailsOptimized` (`aggregatedChildClientComments` at line 1282), `addTicketComment` (`applyCommentResponseState` at line 3966, `maybeReopenBundleMasterFromChildReply` at line 3980, `mirrorCommentToChild` at line 3999)
- `packages/client-portal/src/actions/client-portal-actions/client-tickets.ts` — lines 824–834
- `server/src/lib/api/services/TicketService.ts` — lines 3207–3219
- `packages/tickets/src/actions/comment-actions/commentActions.ts` — lines 414, 563
- `server/src/lib/eventBus/subscribers/slaSubscriber.ts` — `TICKET_RESPONSE_STATE_CHANGED` handler (`handleResponseStateChange`)
- `packages/tickets/src/components/ticket/TicketDetails.tsx` — passes `aggregatedChildClientComments` to `TicketConversation` (line 4855), missing on `TicketBentoLayout` (line 4599)
- `packages/tickets/src/components/ticket/bento/TicketBentoLayout.tsx` — renders `BentoTimelineTile` (lines 1150–1182)
- `packages/tickets/src/components/ticket/bento/BentoTimelineTile.tsx` — unified timeline rendering & lane filtering (`timelineHelpers.ts`)
- `packages/tickets/src/components/ticket/TicketConversation.tsx` — `renderExternalComments` (lines 747–791), only invoked on Client tab (line 814), omitted on All Comments tab (lines 796–807)

## Gotchas to Watch During Implementation

- **Static coverage allowlists**: `server/src/test/unit/product/support/permissionCoveragePinned.ts` (line 349) and `readCoveragePinned.ts` (line 516) reference `maybeReopenBundleMasterFromChildReply` in `packages/tickets/src/actions/ticketBundleUtils.ts`. Check whether moving/delegating triggers those contract tests.
- **Hot-path query budget**: `server/src/test/contract/hotPathQueryBudget.local.test.ts` mocks `maybeReopenBundleMasterFromChildReply`; keep the `ticketBundleUtils.ts` export intact so existing mocks/imports don't break.
- **Durable outbox on inbound email**: On `createCommentFromEmail`, `applyCommentResponseState` receives `announce: announcerFor(eventPublisher)`. The master's `TICKET_RESPONSE_STATE_CHANGED` must use that exact `announce` callback so outbox delivery and SLA subscriber deduplication (`INBOUND_OUTBOX_SLA_CONSUMER`) work identically for master events.
- **Original bundling PRD**: `ee/docs/plans/2026-01-04-ticket-bundling/PRD.md` already specifies read-only view-only aggregation on the master (Flow 3 / Decisions #6) while keeping child email threads intact.
