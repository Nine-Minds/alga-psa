# Client portal: inline live ticket status, public updates, and replies on Service Requests

Card: `82166b67-be9c-4410-90ed-9db2e7ab15fb` — Client portal: Inline live ticket status, public technician updates, and replies on Service Requests (Slice 2 of 2)
Customer ticket: `alga-2026-0003688` (PBNJ Consulting Inc.)
Branch: `codex/seattle-82166b67-be9c-4410-90ed-9db2e7ab15fb`
Stacked after Slice 1 card: `901b90cf-8b8a-48d0-b291-eb1a21ca30f4`
Date: 2026-12-21

## Problem

A client can submit a Service Request and get a linked ticket, but the Service Request pages only show the internal `service_request_submissions.execution_status` (`pending` / `succeeded` / `failed` / `cancelled`). To follow the work and reply, they have to leave Service Requests for Tickets. That is unacceptable when the ticket's board is a sensitive Service Request board (`boards.client_portal_visible = false`, or omitted from the contact's `visibleBoardIds`) — Tickets hides those tickets, and EE ABAC bundle rules are narrowing-only, so no bundle can widen a hidden board back into view.

Slice 2 makes the Service Request detail the single place to follow and reply to a request's linked ticket, while keeping hidden-board linked tickets out of every general ticket surface.

## Locked decisions and boundaries

1. **Anyone who can read the Service Request submission can read the linked ticket's public state and post public replies / upload comment attachments on the linked ticket**, matching the portal's existing record-level `ticket read == comment write` semantics for client principals.
2. **Only the Service Request detail surface and comment attachment downloads/uploads honor the submission-linked grant.** Hidden-board linked tickets must never appear in `/client-portal/tickets` lists, ticket search, dashboard ticket lists/counts, or `/client-portal/documents` attachment lists.
3. **Strict public-only projection**: linked ticket status/number/timestamps, `comments.is_internal = false`, `comment_threads.is_internal = false` (null or false), `comments.publish_state = 'published'`, comment audience visible to `requester`, and only client-visible attachments of those served public comments. No ticket description, ticket title, internal error text, internal commenters, or internal attachments.
4. **The "View Ticket" link is conditional.** Render `/client-portal/tickets/[ticketId]` only when the caller also passes the **normal** portal ticket visibility check (the check used by `getClientTicketDetails`). A hidden-board reader gets the inline thread but no dead/forbidden link.
5. **No schema migration in Slice 2** unless profiling proves the `created_ticket_id` lookup needs an index; the link is already stored on `service_request_submissions.created_ticket_id`.

## Dependency on Slice 1 (card `901b90cf…`)

Slice 1 is not merged in this branch yet. Slice 1 owns and ships:

- `client_portal_visibility_groups.service_request_scope` and the existing default/admin rules;
- JS + SQL visibility predicates for `service_request_submissions` in `packages/authorization/src/portal/visibility.ts`;
- a shared submission read-authorization helper parallel to `ticketReadAuthorization.ts`;
- `same_visibility_group` template + `service_request_submission` registered in `BUNDLE_RULE_RESOURCE_TYPES`;
- the submission visibility wiring in `submissionHistory.ts`, the request-services actions, dashboard counts/activity, and search.

Slice 2 **must call Slice 1's exported server-side submission read check / visibility predicate** and must not re-implement `service_request_scope` in the linked-ticket code. Required Slice 1 contract for Slice 2:

- a callable check equivalent to `canReadServiceRequestSubmission(conn, tenant, user, submissionId)` (or a query-narrowing helper that can test a known submission id) returning a fail-closed boolean using the same visibility + kernel narrowing as Slice 1's list/detail helpers;
- the id-to-row lookup used by the `my-requests` detail action remains Slice 1-filtered.

If Slice 1 exports a differently named helper, adapt only the small call site in `packages/authorization/src/portal/ticketAccess.server.ts` and the new linked-ticket loader; do not duplicate its predicate. Rebase this branch onto Slice 1's merge commit before implementing production code.

## 1. Built-in kernel grant for submission-linked tickets

### 1.1 New relationship template (both facets)

Mirror `readable_via_published_parent`:

- **`packages/authorization/src/kernel/contracts.ts`**
  - add `'readable_via_service_request_submission'` to `RelationshipTemplateKey`;
  - add optional typed field on `AuthorizationRecord`: `readableViaServiceRequestSubmission?: boolean`.
- **`packages/authorization/src/kernel/relationshipTemplates.ts`**
  - add optional adapter hook:
    `applyReadableViaServiceRequestSubmission?(builder: Knex.QueryBuilder, ctx: RelationshipSqlContext): void`;
  - register:
    - `matches(input)` → `input.record?.readableViaServiceRequestSubmission === true` (anything else, including `undefined`, fails closed);
    - `compileSql(builder, ctx)` → call the adapter hook; when absent emit `1 = 0`.
- **`packages/authorization/src/bundles/catalog.ts`**: do **not** add this key to `AUTHORIZATION_TEMPLATE_CATALOG` / `BUNDLE_RULE_RESOURCE_TYPES`. It is a kernel-internal built-in grant, not a tenant-configurable bundle template (same treatment as `readable_via_published_parent`).
- **SQL adapters** (`packages/authorization/src/ticketReadAuthorization.ts` `ticketSqlAdapter` and `packages/tickets/src/lib/ticketAuthorizationSql.ts` `createTicketRelationshipSqlAdapter`, if the latter exists at implementation time): implement the hook as an `EXISTS` over `service_request_submissions s` joined on `s.tenant = ticket.tenant` and `s.created_ticket_id = <ticket alias>.ticket_id`, using Slice 1's submission visibility predicate/helper to express "s is readable by this subject". Do not add this template to `compileTicketReadSql`'s built-in rule set or any list/search query — the template's SQL facet only exists so the registry has no half-implemented rule and so a future record-scope query can express it consistently.
- Add kernel/template unit tests proving matches-only-true, adapter delegation, fail-closed absent adapter, and that the template is not accepted by the bundle catalog validator.

### 1.2 Record decision and entry points

The grant is a record-scope decision for client principals, evaluated only where the linked-ticket boundary allows it.

**`packages/authorization/src/portal/ticketAccess.server.ts`**

- Extend `canAccessTicket` / `canReadTicket` / `canWriteTicket` with a purpose option, e.g.:

```ts
type TicketAccessOptions = { allowServiceRequestSubmissionLink?: boolean };
export const canReadTicket = (conn, tenant, userId, ticketId, options?) => ...
export const canWriteTicket = (conn, tenant, userId, ticketId, options?) => ...
```

- Default (`options` omitted) is unchanged: normal `ticketMatchesVisibility(...)` only. This keeps non-attachment consumers (e.g. `shared/lib/taskDocumentAuthorization.ts`) on today's semantics.
- When `allowServiceRequestSubmissionLink: true` and the principal is a client user:
  1. load the user and ticket as today; deny if user inactive/missing or ticket missing;
  2. if `ticketMatchesVisibility(...)` is true, allow (existing path);
  3. otherwise resolve linked submissions: `service_request_submissions` rows in the same tenant with `created_ticket_id = ticketId` and `client_id = ticket.client_id` (guard against a merge/tenant edge); if none, deny;
  4. for each linked submission id, call **Slice 1's** submission read check for this user; if any is readable, evaluate the new kernel template with `record.readableViaServiceRequestSubmission = true` and `resource: { type: 'ticket', action: 'read' | 'update', id: ticketId }`; allow when the template matches (read and update both use the same grant — locked read == write semantics for clients);
  5. fail closed on any thrown error (existing `try/catch` returns `false`).
- Export a separate ordinary-visibility helper for the "View Ticket" link, e.g. `canOpenTicketInPortalTicketsSurface(conn, tenant, userId, ticketId)`:
  - load the ticket and call the normal visibility predicate (including the same `sharedWorkspaceTickets` read path as `getClientTicketDetails` if the link should work for workspace-only tickets);
  - do **not** consult the submission-linked grant;
  - returns `false` for a hidden board even when the caller can read the linked submission.
- MSP/internal behavior in `ticketAccess.server.ts` is unchanged (kernel bundle narrowing; no client submission grant).

### 1.3 Comment attachment downloads/uploads only

- **`shared/lib/ticketCommentAttachments.ts`**
  - make the two wrappers request the linked-ticket grant:
    - `canAccessAttachmentTicket(...)` → `canReadTicket(..., { allowServiceRequestSubmissionLink: true })`;
    - `canWriteAttachmentTicket(...)` → `canWriteTicket(..., { allowServiceRequestSubmissionLink: true })`.
  - These wrappers already gate:
    - download: `canReadCommentAttachment` → `authorizeAndRedactDocuments` / `api/documents/view/[fileId]` / `getClientTicketDocuments` helper path;
    - upload: `assertDocumentUploadAllowed` (`ticket:update` + `canWriteAttachmentTicket`), `assertAuthorizedAssociationTarget` ticket branch (`canAccessAttachmentTicket`), draft cleanup (`discardCommentAttachmentDrafts`);
    - reconciliation: `reconcileCommentAttachments` (`canWriteAttachmentTicket`).
  - Leave `isPublicAttachmentComment` unchanged: it still requires a non-deleted, non-internal, published comment on a non-internal thread, so an attachment on an internal/scheduled comment never becomes downloadable.
- **Do not touch `applyPublicCommentAttachmentFilter`** (used by `/client-portal/documents`, client document lists, and the client document visibility helper). Hidden-board comment attachments remain absent from general document lists.
- **Do not change** `packages/client-portal/src/actions/client-portal-actions/client-tickets.ts` list/detail visibility (`getClientTickets`, `getClientTicketDetails`, `getClientTicketDocuments`), `dashboard.ts` ticket metrics/activity, or ticket search/indexing. Add regression tests pinning that a hidden-board linked ticket stays absent there.

## 2. Strict public-only linked-ticket projection

Add a server-only loader shared by the Service Request detail page and its reply action, e.g. `server/src/lib/service-requests/clientLinkedTicket.ts` (or under `packages/client-portal/src/lib` if shared actions need it).

### 2.1 Loader API

```ts
loadServiceRequestLinkedTicketPublicView(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,             // authenticated client portal user
  submissionId: string,
): Promise<ServiceRequestLinkedTicketPublicView | null>
```

Steps:

1. Resolve the submission row (`submission_id`, `client_id`, `contact_id`, `requester_user_id`, `created_ticket_id`) and verify **Slice 1** submission readability. Return `null` for unreadable/not-found/no linked ticket. Never accept a ticket id from the client; derive it from `submission.created_ticket_id`.
2. Load the linked ticket without `applyTicketVisibilityFilter` (the submission grant is the authority), scoped to `tenant` and matching `client_id = submission.client_id`. Select only safe fields: `ticket_id`, `ticket_number`, `status_id`, `status_name` (join `statuses`), `status_is_closed`, `updated_at`, maybe `created_at` for sort. Do not select/return ticket description, internal error fields, board id/name, or internal metadata.
3. Project only the public conversation using the same rules as `getClientTicketDetails`:
   - `comments.ticket_id = ticketId`;
   - `comments.is_internal = false`;
   - `comments.publish_state = 'published'`;
   - `comments.deleted_at` handled by the existing portal tombstone projection if tombstones are kept in portal threads (otherwise drop; keep consistent with `/client-portal/tickets`);
   - left join `comment_threads ct` and require `ct.is_internal IS NULL OR ct.is_internal = false`;
   - join root comment `rc` and apply `commentAudienceVisibleSql(trx, { kind: 'requester', tenant }, { thread: 'ct', root: 'rc', comment: 'comments', ownerTenant: 'comments.tenant' })` so shared-work audience restrictions only narrow;
   - optional bundle provenance: keep only the same safe source-comment id behavior as the portal ticket detail or omit entirely — never expose the master ticket id.
4. Project comment authors with the existing allowlist (`redactCommentForClient` / `tombstoneCommentForClient` from `@alga-psa/tickets/lib/commentVisibility`), strip `user_id` / `contact_id` / `actor_reference_id`, resolve only authors in the served public thread (plus assigned staff), and mask `parent_comment_id` when the parent was not served. Extract the pure projection portion of `getClientTicketDetails` (author/avatar/contact maps, provenance, parent masking) into a shared helper under `packages/client-portal/src/lib` so the ticket page and Service Request page cannot drift; keep its existing tests green.
5. Load **only client-visible attachments of served public comments**:
   - `ticket_comment_attachments a` where `a.ticket_id = ticketId`, `a.state = 'attached'`, `a.comment_id IN (served comment ids)`;
   - join `documents d` on `a.document_id = d.document_id` and `d.is_client_visible = true`;
   - project through `projectClientTicketDocument`, then apply `filterReadableCommentAttachments` as defense in depth (or rely on `isPublicAttachmentComment` + grant);
   - **exclude** general ticket documents not attached to a served public comment, internal-comment attachments, removed drafts, and drafts not owned by the caller.
6. Return `{ ticket, conversations, documents, users/contacts as needed by TicketConversation, can_view_ticket_link }` where `can_view_ticket_link` is computed via `canOpenTicketInPortalTicketsSurface` in the same transaction.

### 2.2 Service Request client DTO additions

In `server/src/lib/service-requests/submissionHistory.ts` and the client actions:

- Extend `ServiceRequestClientSubmissionListRow` with live linked-ticket fields (all nullable; left join `tickets` + `statuses` as today only when ticket exists):
  - `ticket_status_id`, `ticket_status_name`, `ticket_status_is_closed`, `ticket_updated_at` (and optionally `ticket_title` only if product asks; do not add title by default).
- Extend `ServiceRequestClientSubmissionDetail` with `requester_name` (contact `full_name` fallback to requester user display name; no ids/emails) and the same linked ticket status/updated fields.
- Keep Slice 1's submission visibility filter on these queries; Slice 2 only projects additional safe fields from the already-authorized submission's linked ticket.
- Add a helper to derive display status: if linked ticket exists show live ticket status badge + last-updated timestamp; if no ticket (or execution failed/cancelled before ticket) keep execution status presentation.

### 2.3 Reply and refresh actions

In `server/src/app/client-portal/request-services/my-requests/actions.ts` (client portal action boundary) add:

- `getMyServiceRequestLinkedTicketAction(submissionId)`:
  - client-user + tenant auth as existing actions;
  - opens a transaction, runs `loadServiceRequestLinkedTicketPublicView` (which re-verifies Slice 1 submission access), returns the public view or `null`.
- `addMyServiceRequestCommentAction(submissionId, content, parentCommentId?)`:
  - client-user auth; transaction;
  - verify submission readable via Slice 1 and resolve `created_ticket_id` server-side; `not found` behavior identical for missing/unreadable submission (conceal existence);
  - validate malformed parent id like `addClientTicketComment`; require parent comment to be on the same linked ticket and public (`is_internal = false`, `publish_state = 'published'`, not deleted);
  - enforce the same coarse RBAC as portal ticket commenting: `hasPermission(user, 'ticket', 'update')` (see Risks — record-level access comes from the submission grant, not RBAC widening);
  - call the shared comment writer extracted from `addClientTicketComment` (below) with `is_internal: false`, `is_resolution: false`, `author_type: 'client'`, `metadata: { responseSource: COMMENT_RESPONSE_SOURCES.CLIENT_PORTAL }`, `user_id`.
  - attachment uploads happen through the existing rich-text upload path against the linked ticket id; the upload gate (`assertDocumentUploadAllowed` / `canWriteAttachmentTicket` / `assertAuthorizedAssociationTarget`) admits the hidden-board ticket through the §1.3 grant. Reconciliation attaches the drafts to the new comment as today.
- Extract the reusable writer body from `packages/client-portal/src/actions/client-portal-actions/client-tickets.ts` (`addClientTicketComment`) into a non-`'use server'` server module, e.g. `packages/client-portal/src/lib/clientTicketCommentWriter.server.ts`:
  - blocknote → markdown, parent/public check, `Comment.insert`, response-state update, `maybeReopenBundleMasterFromChildReply`, `publishCommentEvent` + `persistCommentPublication`, `publishTicketUpdate`;
  - both `addClientTicketComment` (after its existing `resolveVisibleTicket` gate) and `addMyServiceRequestCommentAction` (after submission-derived ticket resolution) call it. This keeps publication/response semantics identical and avoids duplicating outbox logic.
- Do **not** expose edit/delete comment actions on the Service Request surface. Existing `updateClientTicketComment` / `deleteClientTicketComment` remain gated by normal ticket visibility and will continue to refuse hidden-board tickets.

## 3. Client Portal UI

### 3.1 My Requests list

- `server/src/app/client-portal/request-services/my-requests/page.tsx` and `server/src/app/client-portal/request-services/page.tsx` (also renders `MyRequestsTable` for recent requests): pass the new ticket status/updated fields and `can_view_ticket_link` per row.
- `server/src/app/client-portal/request-services/my-requests/MyRequestsTable.tsx`:
  - once a ticket exists, render a **live linked ticket status** badge (using ticket `status_name` / `is_closed` tone) and last-updated timestamp (`ticket_updated_at`, fallback `submitted_at`); keep execution status only as fallback when no ticket or for failed/cancelled/pending.
  - render `ServiceRequestTicketLink` only when `can_view_ticket_link` is true; if the ticket exists but is hidden-board, show the ticket number/status without a link (or plain text) so no broken `/client-portal/tickets/...` link is offered.
  - add localized labels for "Last updated", ticket status fallback, etc.

### 3.2 Submission detail page

- `server/src/app/client-portal/request-services/my-requests/[submissionId]/page.tsx`:
  - fetch the submission detail (Slice 1-filtered) and linked public view in parallel;
  - status section: show live linked ticket status badge + last-updated timestamp when a ticket exists; show requester info (`requester_name` / submitted-by label) alongside submitted answers/attachments; keep submission execution status when no ticket;
  - replace the unconditional `ServiceRequestTicketLink` with the conditional `can_view_ticket_link` from the public view; when false show ticket number as plain text if desired.
- New client component, e.g. `server/src/app/client-portal/request-services/my-requests/[submissionId]/ServiceRequestConversation.tsx` (or exported from `packages/client-portal/src/components`):
  - reuse `TicketConversation` from `@alga-psa/tickets/components` exactly as the portal ticket detail does (`hideInternalTab`, `defaultNewestFirst`, current user via `getCurrentUser`, no internal tab, `onEdit`/`onDelete` disabled);
  - pass the public `ticket` shape (`ticket_id`, `ticket_number`, status fields, `conversations`, `documents` containing only served public comment attachments) and callbacks:
    - `onAddNewComment` → `addMyServiceRequestCommentAction(submissionId, JSON.stringify(content))` then re-run `getMyServiceRequestLinkedTicketAction` (and `router.refresh()` for the server-rendered status/timestamp);
    - `onAddReplyComment` → same action with `parentCommentId`;
    - `onClipboardImageUploaded` / documents refresh → re-run the linked public view action;
    - attachment uploads use the same default `uploadDocument` path as the portal ticket conversation; the server gates are the §1.3 attachment grant;
    - wrap with `TicketDataSourceProvider` using a reduced `TicketDataSource` built from `nativeTicketDataSource` with `capabilities` turned off for surface features not offered here (`reactions: false`, `commentOwnEdit: false`, `commentStatusChange: false`, `commentTimeEntry: false`, `live: false`, etc. — keep the composer/reply upload path enabled) so the inline surface never offers edit/delete/reaction/status/time controls that would route through ordinary ticket APIs. If capability overrides are insufficient, add explicit props to `TicketConversation` to hide those controls rather than branching inside ticket UI.
  - refresh behavior: after a successful reply, the new comment should appear from the server projection (no optimistic internal/private content); show the standard error handling if the action returns a permission/action error.
- Reuse `TicketConversation`'s upload UI/attachment rendering and `addClientTicketComment` publication logic; do not build a second editor or a separate comment uploader.

### 3.3 Localization

Add new keys under `myRequests` / `submissionDetail` in `server/public/locales/en/client-portal/service-requests.json` (and the other existing locale packs through the repo's i18n flow): last updated, linked ticket status fallback, requester label, conversation heading/empty state, reply error copy. Preserve existing keys (`ticketReference`, history labels).

## 4. Tests

Run the repo's relevant package tests after implementation (and `npm run test:i18n` for locale changes). Candidate layout:

1. **Kernel/template unit** (`packages/authorization/src/kernel/...`):
   - `readable_via_service_request_submission` matches only `=== true`; absent/false/undefined denied.
   - compileSql delegates to adapter hook; absent hook emits `1 = 0`.
   - template not exposed in bundle catalog validation.
2. **`ticketAccess.server.test.ts`**:
   - default `canReadTicket` / `canWriteTicket` unchanged (hidden board still denied);
   - with `allowServiceRequestSubmissionLink: true`: readable linked submission grants read and update on hidden-board ticket; hidden/unreadable submission denied; another client/tenant denied; missing malformed ticket denied; internal path unchanged;
   - `canOpenTicketInPortalTicketsSurface` false for hidden board even when submission link grants attachment access;
   - Slice 1 helper failure/throw fails closed.
3. **Attachment boundary tests** (`shared/lib/ticketCommentAttachments` and/or `client-tickets.visibility.test.ts`):
   - `canReadCommentAttachment` allows public attachment on linked hidden-board ticket for a submission reader; denies internal comment attachment, scheduled/canceled comment, internal thread, wrong ticket/client, unreadable submission;
   - `canWriteAttachmentTicket` / `assertDocumentUploadAllowed` allows draft upload to linked hidden-board ticket; denies unrelated hidden ticket; `reconcileCommentAttachments` moves the draft onto the new client reply;
   - `applyPublicCommentAttachmentFilter` / `getClientDocuments` still excludes hidden-board comment attachments;
   - `getClientTickets`, `getClientTicketDetails`, dashboard ticket counts/activity still exclude hidden-board linked tickets; ticket search/index unchanged (regression pin).
4. **Service Request loader/action tests** (`server/src/test/...` or existing `submissionHistory`/portal action test locations):
   - list/detail expose ticket status/updated + requester name, respecting Slice 1 submission visibility;
   - linked public view contains only public comments/threads/published state/requester audience/client-visible comment attachments; excludes internal notes, internal threads, scheduled/canceled/deleted-private rows, other-comment attachments, general ticket documents, ticket description/title/internal ids; masks unserved parent references; resolves only public comment authors;
   - `getMyServiceRequestLinkedTicketAction` returns null for unreadable/other-client submission and no linked ticket;
   - `addMyServiceRequestCommentAction` derives ticket from submission, refuses unreadable submission/parent mismatch, creates a public published client comment + publication outbox + response-state update, reconciles attachments, never accepts internal/resolution flags; failure of Slice 1 check denies before any write.
5. **UI component tests** (`server/src/app/client-portal/request-services/my-requests/...`):
   - list/detail show live ticket status/last-updated instead of only execution status; fallback when no ticket;
   - hidden-board ticket hides View Ticket link; normally visible ticket shows it;
   - detail renders requester info, conversation, and composer; posting calls the submission-scoped action and refreshes; attachments render only public comment attachments;
   - existing `page.test.tsx` expectations for ticket link path updated for the visibility flag.
6. **Regression**: existing `ticketAccess.server.test.ts`, `client-tickets.visibility.test.ts`, `TicketDetails.delete.test.tsx`, document authorization tests, and dashboard tests remain green.

## 5. Implementation order

1. Rebase onto Slice 1 merge; confirm exported submission read check + SQL visibility predicate.
2. Add kernel template + record flag + adapter hook/tests.
3. Extend `ticketAccess.server.ts` with purpose-scoped linked grant + ordinary link helper; wire `ticketCommentAttachments` wrappers; add boundary/regression tests.
4. Extract shared portal conversation projection and comment writer; add Slice 2 submission DTO fields + linked public loader/actions.
5. Build UI: list status/timestamp + conditional link; detail requester/status + inline `TicketConversation` wrapper; localization.
6. Run targeted tests, typecheck/lint for touched packages, and `npm run test:i18n`.

## 6. Open risks / decisions

- **Slice 1 interfaces not visible in this checkout.** Slice 1 is still in progress. The plan assumes it exports a callable submission read check and a SQL visibility predicate; if its final names/shape differ, adapt only the small integration calls and do not duplicate its rules.
- **Coarse RBAC on replies/uploads.** The locked decision fixes record-level access (submission read grants linked-ticket read/update instead of board visibility). The plan keeps the existing portal coarse permissions (`ticket:update` for comments/comment-attachment upload, `document:create` where `uploadDocument` requires it) because `addClientTicketComment` already requires them and dropping them would widen permissions beyond the card. If product intends "submission read alone" to bypass `ticket:update`, that is a policy change to confirm before implementation.
- **`created_ticket_id` multiplicity and lookup cost.** Multiple submissions may reference the same ticket; the plan grants if **any** linked submission is readable. `service_request_submissions.created_ticket_id` has no dedicated index today; per-attachment checks are low volume, but add a Citus-safe index only if profiling warrants it.
- **Projection extraction risk.** Extracting the portal conversation projection from `getClientTicketDetails` must preserve tombstone, provenance-parent masking, author redaction, and audience predicate behavior. Keep existing tests as the safety net; if extraction becomes noisy, duplicate only the pure allowlist projection into a tested helper rather than forking authorization.
- **UI reuse coupling.** `TicketConversation` pulls the native ticket data source for reactions/edit/delete/upload cleanup. The inline Service Request surface must disable ticket-only capabilities and verify the composer + attachment draft lifecycle still work without exposing edit/delete/reaction/status/time calls that would hit ordinary ticket authorization.
- **"Live" refresh semantics.** This plan treats "live" as the linked ticket's current DB status/timestamp and refreshed conversation after posting (re-fetch + router refresh), matching the portal ticket detail's existing behavior. If real-time push (SSE/websocket) is required for technician updates without reload, that is additional work on top of this slice.
- **Requester info scope.** Plan exposes requester display name only (no user/contact ids or email); confirm whether "requester info" also needs contact/email copy.
