# PRD — Bundled Child Reply Master Response State and Grid Visibility

- Slug: `2026-12-15-bundle-child-reply-master-state`
- Date: `2026-12-15`
- Status: Draft
- Reference Ticket: `alga-2026-0003616`

## Summary

When a client replies to a bundled child ticket (by email, client portal, or API), AlgaPSA currently updates `response_state` to `awaiting_internal` only on the child ticket while leaving the bundle master in `awaiting_client` (and any `awaiting_client` SLA pause intact). In addition, while the backend already loads read-only aggregated child replies (`aggregatedChildClientComments`), the default Grid ticket layout (`TicketBentoLayout` / `BentoTimelineTile`) never renders them, and the legacy Entry layout shows them only under the Client tab rather than All Comments.

This plan:
1. Propagates client public replies on a bundled child to the master's `response_state` (`awaiting_internal`) **in `sync_updates` mode only**, preserving the child's original email thread and firing standard `TICKET_RESPONSE_STATE_CHANGED` events (so queue filters, badges, webhooks, and SLA resume work cleanly).
2. Handles closed-master edge cases properly—never setting `response_state` on a closed master when `reopen_on_child_reply` is off, and wiring `reopen_on_child_reply` into the inbound email comment path so reopened masters transition cleanly to open + `awaiting_internal`.
3. Restores return-trip symmetry in `sync_updates` mode so mirroring a staff public reply from master to open children also updates each open child's `response_state` back to `awaiting_client`.
4. Surfaces read-only `aggregatedChildClientComments` in the default Grid timeline (`BentoTimelineTile`) and in the legacy Entry layout's All Comments tab across both bundle modes (`sync_updates` and `link_only`).

## Problem

In `sync_updates` mode (the default ticket bundling mode), technicians work exclusively from the master ticket: child workflow fields (`status_id`, `assigned_to`, `priority_id`) are locked, children are collapsed under the master row in the ticket list, and the master drives SLA tracking.

When a requester replies to their original child email thread:
- The child ticket moves to `awaiting_internal`, but the master remains `awaiting_client`.
- On the ticket list (collapsed bundle view and `Awaiting Internal` filters), the bundle looks idle/waiting on client, so technicians miss the reply.
- If SLA pause-on-`awaiting_client` is active on the master, the SLA clock remains paused even though the client replied.
- Even when a technician opens the master ticket in the default Grid layout, the child's reply is invisible because `aggregatedChildClientComments` is not passed to `TicketBentoLayout` / `BentoTimelineTile`.
- Conversely, when a technician replies publicly on a `sync_updates` master, `mirrorCommentToChild` copies the comment onto children without resetting their `response_state` to `awaiting_client`, leaving children stuck in `awaiting_internal` in expanded/individual views.
- On the inbound email path (`createCommentFromEmail`), `reopen_on_child_reply` is not invoked at all, unlike portal/UI/REST comment paths.

## Goals

- Ensure client public replies on a `sync_updates` bundled child move an open master's `response_state` to `awaiting_internal` across all comment entry points (inbound email, client portal, REST API, MSP UI).
- Ensure `link_only` bundles do **not** mutate the master's `response_state` (or unpause the master's SLA / emit master `TICKET_RESPONSE_STATE_CHANGED` events), because `link_only` children manage their own workflow and communication independently.
- Ensure closed masters are handled consistently:
  - Closed master + `reopen_on_child_reply = false`: master stays closed with cleared (`null`) `response_state`.
  - Closed master + `reopen_on_child_reply = true`: master reopens first (master only, never reopening already-closed siblings) across all comment entry points including inbound email, then gets `response_state = 'awaiting_internal'` in `sync_updates` mode.
- Maintain return-trip symmetry in `sync_updates`: when a staff public comment is mirrored to children via `mirrorCommentToChild`, open children transition to `awaiting_client` (closed children remain cleared).
- Surface `aggregatedChildClientComments` as view-only, child-attributed items in the default Grid timeline (`BentoTimelineTile`) and in the legacy Entry layout's All Comments tab, preserving each child's original email thread without duplicating comments onto the master.

## Non-goals

- Duplicating child replies as native comments on the master ticket or altering inbound email threading onto child tickets.
- Propagating child `response_state` to the master in `link_only` mode.
- Adding a separate collapsed-list child-activity rollup badge for `link_only` bundles (can be considered separately if needed).
- Changing ABAC/authorization rules for which child comments a user can see (`getTicketDetailsOptimized` already enforces child-ticket authorization before populating `aggregatedChildClientComments`).
- Changing client portal visibility of sibling child comments (aggregated child comments remain MSP-only).

## Users and Primary Flows

### 1. Client replies by email/portal to a `sync_updates` child (open master)
1. Client replies to their original child ticket thread (email or client portal).
2. System logs the comment on the child ticket (preserving its email thread) and sets the child's `response_state = 'awaiting_internal'`.
3. Because the child's bundle mode is `sync_updates` and the master is open, the system also sets the master's `response_state = 'awaiting_internal'` and emits `TICKET_RESPONSE_STATE_CHANGED` for the master (via the same transactional outbox/after-commit announcer).
4. Master SLA pause for `awaiting_client` resumes automatically via the existing `slaSubscriber`.
5. If another child in the same bundle replies while the master is already `awaiting_internal`, the master update is a no-op and emits no duplicate event.

### 2. Client replies to a `sync_updates` child (closed master)
1. Client replies by email, portal, or API to a child whose master is closed.
2. If `ticket_bundle_settings.reopen_on_child_reply` is `true`, the system reopens **only the master** (preserving sibling closure states) and then transitions the master's `response_state` to `awaiting_internal`.
3. If `reopen_on_child_reply` is `false` (or missing), the master remains closed and its `response_state` remains `null`.

### 3. Client replies to a `link_only` child
1. Client replies to a child whose master has `mode = 'link_only'` (or no `ticket_bundle_settings` row).
2. Child's `response_state` updates to `awaiting_internal`.
3. Master's `response_state` is untouched and no `TICKET_RESPONSE_STATE_CHANGED` event is emitted for the master.
4. When a technician opens the master ticket, the child reply is still visible as a read-only attributed item in the timeline.

### 4. Technician views and responds from the master ticket (Grid and Entry layouts)
1. Technician sees the `sync_updates` master flagged `Awaiting Internal` in the ticket list and opens it in the default Grid layout.
2. In the timeline tile (`BentoTimelineTile`), the child's reply appears chronologically in both the All and Client/Public lanes, visually attributed to the child ticket (child ticket number link, title, and client name when applicable) and marked read-only (no edit/delete/inline-reply actions on the master thread).
3. Technician posts a public reply on the master.
4. Master moves to `awaiting_client`, the reply mirrors to children via `mirrorCommentToChild`, and each open child also moves to `awaiting_client` (respecting `isResponseStateTrackingEnabled`; closed children stay cleared).

## UX / UI Notes

- **Grid layout (`TicketBentoLayout` -> `BentoTimelineTile`):**
  - Thread `aggregatedChildClientComments` from `TicketDetails.tsx` through `TicketBentoLayout.tsx` into `BentoTimelineTile.tsx` when `bundle?.isBundleMaster` is true.
  - Interleave aggregated child replies into the chronological timeline nodes alongside master comments/events.
  - Lane classification: aggregated child replies belong to the public/client conversation lane, so they appear in **All** and **Public / Client** filters and do **not** appear in **Internal** or **System/Activity** filters.
  - Display each item with clear child attribution: source label (e.g., child ticket number as a clickable link to `/msp/tickets/<child_ticket_id>`, child ticket title, and client name when present) and a subtle read-only/bundled-child indicator.
  - Disable mutation controls (edit, delete, reply-to-thread) on aggregated child items so technicians never mistakenly reply into the master thinking it threads onto the child's email conversation.
  - Follow existing `TicketBentoLayout` / `CommentItem` / Alga UI component conventions and i18n keys (no raw UUIDs).
- **Legacy Entry layout (`TicketConversation`):**
  - Continue rendering `externalComments` on the Client tab and also surface them in the **All Comments** tab for MSP views (`!hideInternalTab`) so technicians using Entry layout don't have to switch tabs to notice child replies.
  - Keep `hideInternalTab` (client portal) unaffected.

## Requirements

### Functional Requirements

- **F001 — Shared child-to-master reopen helper (`shared/lib/tickets/`)**: Extract the core master-only reopen logic from `packages/tickets/src/actions/ticketBundleUtils.ts` (`reopenBundleMasterOnly` / `maybeReopenBundleMasterFromChildReply`) into a shared module (e.g., `shared/lib/tickets/bundleReopen.ts`) so `shared/workflow/actions/emailWorkflowActions.ts` can call it without introducing a `shared -> packages/tickets` cycle, while `ticketBundleUtils.ts` re-exports/delegates to it.
- **F002 — Wire `reopen_on_child_reply` into inbound email replies**: In `createCommentFromEmail` (`shared/workflow/actions/emailWorkflowActions.ts`), when a non-internal reply lands on a ticket (`!result.is_internal` and `!commentData.opensTicket`), invoke the shared reopen-master helper inside the transaction before applying response-state updates.
- **F003 — Ensure reopen runs before response-state propagation across all comment paths**: On existing comment entry points (`client-tickets.ts`, `TicketService.ts`, `optimizedTicketActions.ts`, `commentActions.ts`), ensure `maybeReopenBundleMasterFromChildReply` runs before (or is coordinated with) master response-state propagation so a freshly reopened closed master receives `awaiting_internal`.
- **F004 — Propagate child client replies to open `sync_updates` master `response_state`**: In `applyCommentResponseState` (`shared/lib/tickets/responseState.ts`), when a public client comment (`!isInternal && authorType === 'client'`) is applied to a bundled child (`master_ticket_id IS NOT NULL`), look up the master's `ticket_bundle_settings` and open/closed status. When `effectiveBundleMode(settings) === 'sync_updates'` and the master is open (`!master.is_closed`), transition the master's `response_state` to `awaiting_internal` inside the same transaction and announce via the same `announce` sink (idempotent no-op when already `awaiting_internal`).
- **F005 — Guard `link_only`, closed masters, internal notes, and disabled tracking**: Do **not** change the master's `response_state` or emit `TICKET_RESPONSE_STATE_CHANGED` for the master when: (a) bundle mode is `link_only` or settings row is absent, (b) master is closed (and not reopened), (c) the child comment is internal, (d) author is not `client`, or (e) `isResponseStateTrackingEnabled` is false for the tenant.
- **F006 — Return-trip symmetry in `mirrorCommentToChild`**: When a public staff comment on a `sync_updates` master is mirrored to a child via `mirrorCommentToChild` (`packages/tickets/src/actions/ticketBundleUtils.ts`), if the child is open (`!is_closed`), the comment is not closing the child, and `author_type === 'internal'`, update the child's `response_state` to `awaiting_client` through `applyCommentResponseState` (respecting tenant tracking setting and emitting `TICKET_RESPONSE_STATE_CHANGED` only on actual change). Never set `awaiting_client` on a closed child.
- **F007 — Pass `aggregatedChildClientComments` into Grid layout (`TicketBentoLayout` -> `BentoTimelineTile`)**: Forward `bundle?.isBundleMaster ? aggregatedChildClientComments : []` from `TicketDetails.tsx` to `TicketBentoLayout.tsx` and `BentoTimelineTile.tsx`.
- **F008 — Render read-only attributed child replies in `BentoTimelineTile`**: Interleave aggregated child replies chronologically in `BentoTimelineTile.tsx` under All and Client/Public lanes (excluded from Internal lane), displaying child ticket link (ticket number, no raw UUID), child ticket title, and client name when present, with edit/delete/reply controls disabled.
- **F009 — Surface `externalComments` in Entry layout's All Comments tab**: In `TicketConversation.tsx`, render `externalComments` in the All Comments tab as well as the Client tab for MSP views (`!hideInternalTab`), without changing client portal tabs or comment counts/mutation rules.

### Non-functional Requirements

- **Idempotency & single event emission**: Multiple consecutive child replies when the master is already `awaiting_internal` must not emit duplicate `TICKET_RESPONSE_STATE_CHANGED` events or webhooks.
- **Durable outbox compatibility**: On the inbound email path, master `TICKET_RESPONSE_STATE_CHANGED` events must flow through the injected `announcerFor(eventPublisher)` transactional outbox publisher, identical to the child event.
- **Tenant isolation & ABAC**: All DB reads/writes for bundle lookup, master reopen, and master/child `response_state` updates must be tenant-scoped via `tenantDb(trx, tenant)`. Grid rendering must consume only the already-authorized `aggregatedChildClientComments` array returned by `getTicketDetailsOptimized`.
- **No schema migration required**: Uses existing `tickets.master_ticket_id`, `tickets.response_state`, `tickets.is_closed`, `statuses.is_closed`, and `ticket_bundle_settings` (`mode`, `reopen_on_child_reply`).

## Data / API / Integrations

- **Database tables touched (read/write, no schema changes):**
  - `tickets` (`master_ticket_id`, `response_state`, `status_id`, `is_closed`, `closed_at`, `closed_by`, `updated_at`, `updated_by`)
  - `statuses` (`status_id`, `is_closed`)
  - `ticket_bundle_settings` (`master_ticket_id`, `mode`, `reopen_on_child_reply`)
  - `tenant_settings` (`ticket_display_settings` / `settings.ticketing.display.responseStateTrackingEnabled`)
- **Events & downstream subscribers:**
  - `TICKET_RESPONSE_STATE_CHANGED` emitted for the master ticket triggers `slaSubscriber.ts` (`handleResponseStateChange`), resuming any `awaiting_client` SLA pause on the master, and triggers outbound `ticket.response_state_changed` webhooks.
  - `TICKET_STATUS_CHANGED` / `TICKET_BUNDLE_REOPENED` emitted when `reopen_on_child_reply` reopens a closed master on inbound email, matching portal/UI/REST reopen behavior.
- **Key code locations:**
  - `shared/lib/tickets/responseState.ts` (`applyCommentResponseState`)
  - `shared/workflow/actions/emailWorkflowActions.ts` (`createCommentFromEmail`)
  - `packages/tickets/src/actions/ticketBundleUtils.ts` (`maybeReopenBundleMasterFromChildReply`, `reopenBundleMasterOnly`, `mirrorCommentToChild`)
  - `packages/tickets/src/actions/optimizedTicketActions.ts` (`getTicketDetailsOptimized`, `addTicketComment`)
  - `packages/client-portal/src/actions/client-portal-actions/client-tickets.ts`
  - `server/src/lib/api/services/TicketService.ts`
  - `packages/tickets/src/actions/comment-actions/commentActions.ts`
  - `packages/tickets/src/components/ticket/TicketDetails.tsx`
  - `packages/tickets/src/components/ticket/bento/TicketBentoLayout.tsx`
  - `packages/tickets/src/components/ticket/bento/BentoTimelineTile.tsx`
  - `packages/tickets/src/components/ticket/TicketConversation.tsx`

## Security / Permissions

- Child comments shown on the master Grid timeline come strictly from `aggregatedChildClientComments` already filtered through `filterAuthorizedTickets` / child-record ABAC in `getTicketDetailsOptimized` (covered by `childRecordScope.integration.test.ts`).
- System-driven master `response_state` updates and master reopen on inbound/client child replies run inside the comment transaction scoped to `tenant`, and never leak child content across tenants or expose internal notes.
- If `maybeReopenBundleMasterFromChildReply` moves or delegates to `shared/`, update any permission/read coverage allowlist entries (`permissionCoveragePinned.ts`, `readCoveragePinned.ts`) if static analysis checks flag the moved export.

## Observability

- Standard `TICKET_RESPONSE_STATE_CHANGED` event logging and `TICKET_BUNDLE_REOPENED` ticket activity entries already record master transitions for audit and troubleshooting.

## Rollout / Migration

- No database migration or feature flag required; behavior applies immediately upon deployment for tenants with response-state tracking enabled.
- Verify both CE and EE builds/tests pass (ticket bundling lives in shared/tickets packages; ensure no EE-only imports leak into CE code).

## Open Questions

- None blocking implementation. (If `link_only` collapsed-list child-reply indicators are requested later, handle as a separate list-rollup enhancement rather than mutating master `response_state`.)

## Acceptance Criteria (Definition of Done)

- [ ] Client public reply (email, portal, or API) on a `sync_updates` child moves an open master from `awaiting_client` (or `null`) to `awaiting_internal` and emits `TICKET_RESPONSE_STATE_CHANGED` for the master (resuming an `awaiting_client` SLA pause on the master).
- [ ] Subsequent child replies when the master is already `awaiting_internal` do not emit duplicate `TICKET_RESPONSE_STATE_CHANGED` events for the master.
- [ ] Client public reply on a `link_only` child does **not** alter the master's `response_state` or emit `TICKET_RESPONSE_STATE_CHANGED` for the master.
- [ ] Client public reply on a `sync_updates` child whose master is closed:
  - Leaves master closed with `response_state = null` when `reopen_on_child_reply = false`.
  - Reopens only the master (including via inbound email) and sets master `response_state = 'awaiting_internal'` when `reopen_on_child_reply = true`.
- [ ] Internal notes on a child never change the master's `response_state`.
- [ ] Public staff reply on a `sync_updates` master mirrored via `mirrorCommentToChild` transitions open children to `awaiting_client` and leaves closed children cleared.
- [ ] Master ticket in default Grid layout (`BentoTimelineTile`) displays read-only, child-attributed `aggregatedChildClientComments` chronologically in All and Public/Client lanes (excluded from Internal lane), linking cleanly to each child ticket.
- [ ] Master ticket in legacy Entry layout (`TicketConversation`) displays `externalComments` in both All Comments and Client tabs for MSP users without affecting client portal views.
- [ ] DB-backed integration tests and UI/component tests pass, with no regressions in existing bundling, inbound email, SLA, or ABAC test suites.
