# PRD — Scope client-portal billing, visibility and report actions to the caller's client and permissions

- Slug: `2026-11-12-security-client-portal-and-report-client-scoping`
- Date: `2026-11-12`
- Status: Draft
- Source: 9 security follow-up cards (12 findings) from post-merge security reviews. Every card is copied verbatim into `source-findings.md` in this folder; that file is the lossless record and must not be edited.

## Summary

Several server actions that the client portal and the MSP reporting screens expose to the browser derive "which client" or "which records" from the wrong thing. Some trust a caller-supplied identifier (a billing-profile id, a client id), some check only that the caller is authenticated or belongs to a client, and some apply the right row scope but skip the role permission (billing read, ticket read) that the rest of the surface enforces. The result is that a logged-in portal contact, or a restricted internal user, can read or change data that belongs to another client, another role, or a record the product has deliberately not published yet.

This plan fixes all twelve findings in a single PR with one mechanism: resolve identity from the session principal, bind every caller-supplied id to that identity inside the query, and require the canonical permission and scope for the resource at a shared boundary instead of per action. The three sections under "The shared mechanism" (portal principal boundary, client-visible quote contract, resource-aware report authorization) are not separate features; they are the same boundary pattern applied where this plan's actions read data (portal billing, portal quotes, reporting). Appointments and the dashboard are consumers of that boundary: they reuse the same identity-from-session and permission/scope checks and add no new mechanism.

## Problem

Findings are grouped by area. Locations are those verified on `origin/main` on 2026-11-12 (see SCRATCHPAD.md for the per-finding still-present/moved check).

Client-portal billing and payments (account.ts, client-billing.ts):
- A portal user can disable autopay on another client's billing profile by passing that profile's id; the ownership check only runs when the caller has a per-profile restriction, and the default is "unrestricted within my client", so the id is never tied to the caller's client. The same shape exists for reading an autopay profile overview.
- Payment-method listing and removal do not require the billing-read permission that hides the billing navigation, so a role without billing access can enumerate and delete saved cards.
- Current-usage returns whole `service_catalog` rows (including cost, vendor, manufacturer) and skips the billing-read permission.
- The portal quote list returns every non-draft quote, so `pending_approval` and `approved` (not yet sent) quotes are visible, downloadable as PDF, and readable by id before the MSP publishes them.
- Quote detail (and the list) return the whole internal quote aggregate: internal notes, item cost and cost currency, created/updated-by ids, and activity rows including internal approval comments.
- Portal acceptance records the newer quote as accepted even when the MSP edited price or terms after the client loaded the page, because acceptance is not bound to the content the client reviewed. The email-link channel already binds to a content fingerprint; the portal channel does not.
- The dashboard recent-activity feed returns invoice numbers, totals, currencies, service periods and quote status to contacts whose role has no billing-read permission (and the dashboard invoice-count tile is the same kind of projection).

Client-portal visibility (appointments):
- The appointment booking setup action lists open tickets for the whole client without the contact-visibility filter, so a contact restricted to their own tickets or selected boards can enumerate other contacts' and hidden boards' tickets (ids, numbers, titles). Sibling appointment paths that accept or look up a ticket id check only client ownership.

Reporting:
- The client dropdown action requires only authentication, so a portal contact receives every client's id and name in the tenant.
- The per-client report actions (hours by service, remaining bucket units, usage metrics) trust a caller-supplied client id; the shared per-client check explicitly waves every client-type user through, and none of these actions checks a resource permission. A portal user can read another same-tenant client's time, bucket and usage data.
- Report client scoping is computed once from the `client` resource's rules and mapped onto every report table. Bundle rules are per resource, so a user restricted on `ticket` (or `time_entry`, `project`, ...) but with no `client` rule is treated as unrestricted for that data.
- The ticket aging report (permission `reports:read` only) returns ticket ids, numbers, titles and client names from the whole tenant relation, not the tickets the user may read, and does not apply field redaction.

## Goals

1. A portal user can only read or mutate data that belongs to the client resolved from their own session, for every action in this plan, and the answer never depends on a client or profile id the browser supplied.
2. Every portal billing/payment/usage/dashboard-financial action requires the same billing-read permission through one shared boundary, so adding a new payment action cannot silently skip it.
3. Quotes are visible to a portal client only after the MSP has published (sent) them, and the portal response is an explicit allow-list DTO that cannot carry internal fields.
4. A portal quote decision binds to the exact content the client saw, using the same fingerprint mechanism as the email-link channel; a mismatch yields a "changed, reload" result and persists nothing.
5. Portal ticket candidates for appointments honor the same visibility filter as the portal ticket list.
6. Reporting authorization is planned per resource actually read by each report root/anchor (intersecting every applicable scope), and hand-written reports declare the resources they read.
7. Reporting actions that take a client id enforce own-client for portal principals (fail closed) and the right resource permission for everyone; the client dropdown is an MSP-only, client-readable-scoped list.
8. The ticket aging report requires `ticket:read`, applies the canonical ticket read scope to every aggregate and detail query, and projects detail rows through the standard redaction mechanism.

## Non-goals

- Redesigning the bundle/authorization compiler or the portal visibility-group model. We use the existing kernel, `createTicketReadScope`, `applyTicketVisibilityFilter`, `getClientContactVisibilityContext`, `resolveClientReadScope` and `projectReadableRecord`.
- Changing which roles have billing read, or the portal navigation rules.
- Adding audit logging, metrics or feature flags.
- Reworking MSP-side quote editing, except for whatever the portal fingerprint check needs from the quote/item row locks.
- Auditing every other portal action. Sibling actions found while tracing these findings are listed as extra features and marked `verifyFirst`; anything further goes to a new card.

## Users and Primary Flows

- Portal contact with a billing-capable role: sees payments, autopay, usage, quotes, dashboard financial activity for their own client only. Unchanged except that unpublished quotes disappear and acceptance can return "quote changed, reload".
- Portal contact without billing-read: no payment data, no current usage, no invoice/quote activity or invoice-count tile on the dashboard, no way to call the actions directly.
- Portal contact restricted by visibility group (contact-scoped tickets, selected boards, billing-profile restrictions): sees only permitted tickets when booking an appointment; billing-profile restrictions continue to apply on top of the new client binding.
- MSP user with a client- or ticket-restricting authorization bundle: reports and dropdowns show only data in scope for each resource.
- MSP user with `reports:read` but no ticket read: cannot get ticket-detail report output.

## UX / UI Notes

- No new screens. Acceptance in the portal quote page shows the existing "quote is no longer in a valid state" style message for the changed/reload result and refetches the quote (new copy added to the existing `client-portal` locale namespace via the standard i18n files).
- The dashboard hides the financial tiles/feed entries when billing-read is absent; it should not show an error for it. The action returns the capability result the UI uses (see "Per-area approach").
- Appointment modal and client dropdown: no visible change for authorized users.

## The shared mechanism

Three small, composable pieces. Each is applied at its boundary; none is a per-action flag.

### 1. Portal principal boundary (client-portal package)

One boundary helper used by every portal billing/payment action (name to be chosen to match local conventions, for example `withPortalBillingAccess` or `requirePortalClientAccess(trx, user, tenant, { billingRead: true })`). It:

- resolves the client id from the session contact (existing `getClientIdFromPortalUser`), failing closed when the principal is not a client user or has no client;
- optionally requires `hasClientBillingReadPermission` (existing, role-based `billing:read`) and returns the existing permission-error shape on failure;
- returns `{ clientId }` for the action to scope its queries.

A companion `assertBillingProfileOwnedByClient(trx, tenant, clientId, billingProfileId)` loads the profile with both `billing_profile_id` and the caller-derived `client_id` and returns "not found" on mismatch. This ownership-plus-permission gate is then applied to every autopay/payment action (list, set default, remove, card setup start/complete, autopay overview/enroll/disable), then the existing `getPermittedBillingProfileIds` restriction narrows further. The autopay bridge keeps its documented "no authorization" contract; the gate lives in the portal actions that call it.

Reporting needs the same identity resolution for portal principals. Check package dependency direction first: if reporting must not import billing, lift the identity helper to a lower shared layer rather than duplicating it.

### 2. One client-visible quote contract (billing package, consumed by portal)

- Publication policy: a single predicate over the durable publication state (sent), applied at query time in `Quote.listByClient` for portal use, `authorizePortalUserForQuote` (which feeds detail, PDF, locations and the decision service), and the dashboard quote activity. Pending-approval and approved-but-unsent quotes are absent from lists and indistinguishable from nonexistent in direct requests. Decide the exact set (sent and every post-send state) from the status model and `sent_at`; do not rely on `status !== 'draft'`.
- Client-safe projection: a portal DTO built from the existing public-quote allow-lists (`PUBLIC_QUOTE_FIELDS`, `PUBLIC_QUOTE_ITEM_FIELDS`) extended only with what the portal page needs (quote id, item ids for optional-item selection, tax preview values). Never `internal_notes`, `cost`, `cost_currency`, `created_by`/`updated_by`/`accepted_by`, client/contact ids beyond the caller's own, converted contract/invoice ids, or activities. The list action returns a list DTO built the same way (the list currently returns `q.*`).
- Content fingerprint: the portal reuses `computePublicQuoteFingerprint` / `fingerprintPublicQuoteView` over the same projection the portal renders. `getClientQuoteById` returns the fingerprint with the DTO; accept and reject send it back; `decideQuote` for the portal actor locks the quote row and its item rows, recomputes the projection inside the decision transaction and returns a `changed` result unless it matches, before persisting selections or the decision. The email-link service already implements this ordering and is the reference.

### 3. Resource-aware report authorization (reporting package)

- Every hand-written report action and every report definition declares the resources it reads (for example `ticket`, `time_entry`, `client`). The planner resolves a read scope per declared resource (`resolveClientReadScope` with that `resourceType`, or the resource's own read scope such as `createTicketReadScope`) and ANDs them per table/anchor, so a restriction on any resource it reads applies. Tables with no resource mapping fail closed using the existing refusal types.
- Per-client report actions go through one guard (extending `clientOutOfScopeError`) that, for portal principals, resolves the principal's client and requires equality, failing closed when identity is unavailable, and, for all principals, requires the resource permission before any query.
- MSP-only reporting actions (client dropdown and the per-client dashboards that back MSP screens) require an MSP principal in addition to their permission.

## Per-area fix approach

### Client-portal payments (F002, F003, F013, F014, F015)
- Put the portal principal boundary in front of every payment/autopay action in `account.ts`. Listing and removal require billing-read. Autopay disable, overview, enroll, set-default, remove and card setup validate that the profile or method belongs to the caller-derived client before any bridge call (the bridge performs no authorization by design).
- Keep `getPermittedBillingProfileIds` as the second, narrowing check. Remember it returns null for "unrestricted within my client"; that null must never stand in for "owned by my client".

### Client-portal billing reads (F010, F011, F012, F016, F017, F018)
- Replace `quote.status !== 'draft'` with the publication policy at query level; remove the post-query JS filter.
- Replace the `IQuote` / `IQuoteWithClient` returns with allow-list DTOs; `getCurrentUsage` returns bucket-usage and service DTOs selected by explicit column lists and requires billing-read first.
- Add fingerprint binding to portal accept (and reject, per "every decision channel") through `decideQuote`.

### Dashboard (F009, F019)
- `getRecentActivity` and `getDashboardMetrics` evaluate billing-read once (alongside the existing `hasClientProjectReadPermission` precedent) before issuing invoice or quote queries, and omit financial entries/counts when absent. The UI composes tiles from the capability instead of showing empty or misleading values.

### Appointments (F001, F023, F024)
- Extract the portal-visible-ticket query already used by the ticket list (`getClientContactVisibilityContext` + `applyTicketVisibilityFilter` with the portal column mapping) into a shared helper and use it for booking candidates, and for the ticket-id ownership checks in create, update and by-ticket lookup.

### Reporting (F004, F005, F006, F007, F020, F021, F022, F025)
- Dropdown: require MSP principal and the client read permission, keep the existing client narrowing.
- Planner: resource-aware as described; reuse `createTicketReadScope` and `projectReadableRecord('ticket', ...)` for the ticket aging report and audit the sibling hand-written reports that read tickets, time entries or projects.
- Per-client actions: guard first, then query; add the resource permission each needs (time entries for hours, billing/contract data for buckets and recent invoices, usage data for usage metrics).

## Ordering and risk notes

1. This is one PR. Within it, order the commits: shared helpers first (portal principal boundary, publication policy, quote DTO, visible-ticket helper, report guard and resource declaration), then convert actions one area at a time. The commit order is for reviewability and bisecting only; the areas are not shipped or released separately, because they share the helpers and one regression-test run.
2. Legitimate callers that could break:
   - MSP screens that call the client dropdown and per-client report actions (credits table, client contract-line dashboard) must keep working for MSP users who hold the permission; verify the permission chosen per action matches roles that already see those screens.
   - Portal users whose role lacks billing-read will lose the dashboard invoice/quote entries. That is the intended behavior.
   - Quotes that are `approved` but not yet sent will vanish from the portal list; confirm no portal flow depends on seeing them.
   - Portal quote UI must send the fingerprint; an old open tab without it must get a clear reload message, not a silent accept. Decide fail-closed (reject missing fingerprint) for portal acceptance.
   - Row locks on quote items extend the decision transaction; the email-link path already does this.
3. No migrations are expected. If a content-fingerprint column is needed on `quote_decisions` for portal decisions, one already exists from the email-link work (verify it is nullable for portal rows).
4. Citus: new queries must use `tenantDb` / tenant-colocated joins like their neighbors.
5. Every finding is a judgment with evidence, not proof. The implementer confirms by reading the code at the listed location on current main, then either fixes it and adds a regression test that fails without the fix, or records why it is not real. Findings are never dropped from this plan because they look fixed; they are marked `verifyFirst` and closed with evidence.

## Security / Permissions

- Identity comes only from the session principal; no caller-supplied client or profile id is trusted without a query-level bind to the caller's client.
- Billing surfaces use the role-based `billing:read` check (`hasClientBillingReadPermission`); ticket report output uses `ticket:read`; report entry points keep `reports:read`.
- Failure shape: portal actions use the existing permission-error / not-found result shapes so the UI keeps working; an out-of-scope id is indistinguishable from a nonexistent one.
- Responses crossing the browser boundary are allow-list DTOs (quotes, usage, report detail rows).

## Observability

Out of scope.

## Rollout / Migration

- No feature flag. Ships as a single PR (one release unit); no per-area staging. No data migration expected (see risk note 3).
- Existing saved payment methods and autopay enrollments are unaffected.

## Open Questions

1. Exact post-send quote statuses that remain portal-visible (accepted, rejected, expired, converted, superseded, cancelled): derive from `sent_at` plus the status model; confirm with the quote lifecycle owner.
2. RESOLVED (default, verify at implementation): hours by service type requires `time_entry:read`; remaining bucket units, usage metrics and recent client invoices require `billing:read`. The implementer must confirm these match the roles that already see the MSP client contract-line dashboard and credits screens, and adjust the mapping only with evidence from those screens; T012 asserts the pinned mapping.
3. RESOLVED: the portal reject path is server-bound to the fingerprint exactly like accept (the source card requires every decision channel); a mismatch or missing fingerprint on reject returns the changed/reload result and persists nothing. Covered by T007 (server) and T008 (UI).
4. Where the shared portal identity helper lives so reporting can use it without a feature-to-feature import.

## Acceptance Criteria (Definition of Done)

- For each of the 12 findings (and each extra feature), the implementer either has a regression test that fails without the fix, or has recorded concrete code evidence (file:line) that the finding is not real or already closed.
- A portal contact cannot: disable or read autopay for another client's profile; list or remove payment methods without billing-read; read current usage without billing-read or receive any cost/vendor/manufacturer field; see unsent quotes in the list, detail, PDF or locations; receive internal quote fields or activities; accept a quote whose content changed after load; see invoice or quote activity or invoice counts on the dashboard without billing-read; see tickets hidden by their visibility group when booking an appointment; list the tenant's clients via the reporting dropdown; read another client's hours, bucket or usage report.
- An internal user restricted on `ticket` (but not `client`) cannot see out-of-scope tickets in the ticket aging report, and cannot get ticket-detail rows without `ticket:read`; redacted fields stay redacted.
- Reports declare the resources they read and the planner intersects every applicable scope, failing closed on an unmapped table.
- Shared helpers are used by every action in this plan; no new near-duplicate of an existing component or helper (standards: `docs/AI_coding_standards.md`).
- Existing authorized flows (portal billing, quote accept for unchanged quotes, MSP reports and dashboards) still pass their tests.

## Source cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| `865ec913-d1cf-59ac-be74-b82361d7f992` | Security: authz in getAvailableServicesAndTickets | https://github.com/Nine-Minds/alga-psa/pull/4309 |
| `3fd0ed39-254d-51ea-bfe3-3f3868a3642a` | Security: 2 findings in account.ts | https://github.com/Nine-Minds/alga-psa/pull/4309 |
| `f23ca215-c76c-5ac7-8a6e-599ae6e076a4` | Security: authz in fetchClientsForDropdown | https://github.com/Nine-Minds/alga-psa/pull/4299 |
| `668c63f2-2c18-5d0e-ab08-e838548a6168` | Security: authz in resolveReportClientScope | https://github.com/Nine-Minds/alga-psa/pull/4299 |
| `c9c7f09f-7f5d-55d8-a560-51e5ba22693b` | Security: authz in clientOutOfScopeError | https://github.com/Nine-Minds/alga-psa/pull/4299 |
| `7df42b74-bf57-5202-a527-124fcadb8b05` | Security: authz in getTicketAgingReport | https://github.com/Nine-Minds/alga-psa/pull/4298 |
| `00eeecb2-4bbe-53d6-b7b7-ab9f66e2f999` | Security: other in acceptClientQuote | https://github.com/Nine-Minds/alga-psa/pull/4211 |
| `e3a39da9-faea-5865-8e1e-b3bfefabda20` | Security: authz in getRecentActivity | https://github.com/Nine-Minds/alga-psa/pull/4206 |
| `5bdfc9c2-a1a6-5581-a742-0ff70214c30f` | Security: 3 findings in client-billing.ts | https://github.com/Nine-Minds/alga-psa/pull/3801 |
