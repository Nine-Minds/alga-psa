# Scratchpad — Scope client-portal billing, visibility and report actions to the caller's client and permissions

- Plan slug: `2026-11-12-security-client-portal-and-report-client-scoping`
- Created: `2026-11-12`

## What This Is

Working notes for the implementer. `source-findings.md` is the verbatim record of the 9 source cards (12 findings); do not edit it. Findings are judgments with evidence, not proofs: confirm each by reading the code, then fix with a regression test that fails without the fix, or record file:line evidence that it is not real.

## Decisions

- (2026-11-12) One shared mechanism per area instead of per-action patches: portal principal boundary (client from session + billing-read + profile ownership), one client-visible quote contract (publication policy + allow-list DTO + content fingerprint), resource-aware report planner. Rationale: three different cards independently found the same missing "permission + identity at one boundary" shape.
- (2026-11-12) Reuse, do not duplicate: `getClientIdFromPortalUser` / `hasClientBillingReadPermission` (billing lib), `getPermittedBillingProfileIds`, `computePublicQuoteFingerprint`, `PUBLIC_QUOTE_*_FIELDS`, `createTicketReadScope`, `resolveClientReadScope`, `applyTicketVisibilityFilter`, `projectReadableRecord`.

## Verification of each finding against code (origin/main, 2026-11-12)

IMPORTANT: local `main` in the primary checkout was behind `origin/main` by about 154 commits when this was written and lacked the reporting client-scope work (PRs 4298/4299/4309 area). All checks below were read from `origin/main` (`git show origin/main:<path>`). Work from an up-to-date branch.

Status legend: present = finding reproduces by reading; moved = same defect, different lines/shape; partial = part fixed, remainder present.

| Id | Finding | Status | Notes |
| --- | --- | --- | --- |
| F001 | getAvailableServicesAndTickets ticket enumeration | present | appointmentRequestActions.ts:1541-1643; ticket query 1609-1619 is client_id + closed_at only, no visibility filter. Create (434-448), update (871-887), by-ticket lookup (1725-1737) check client ownership only (see F023). |
| F002 | disableClientPortalAutopay unbound profile | present | account.ts:475-482. getPermittedBillingProfileIds returns null when the user has no restriction rows (clientBillingProfileAccess.ts), so the ownership branch never runs. autopayBridge.ts header states it performs no authorization. |
| F003 | removePaymentMethod / getPaymentMethods without billing-read | present | account.ts:364-422. Neither action calls hasClientBillingReadPermission. Ownership by client_id is checked in remove. |
| F004 | fetchClientsForDropdown enumerates clients | present (moved) | clientDropdownActions.ts now narrows through createClientScopeContext (bundle rules only, builtinRules: [] and UNNARROWED fast path when tenant has no published assignment) but still has no user_type / client:read check. Callers are MSP (billing CreditsTable). |
| F005 | resolveReportClientScope uses `client` rules for every table | present (moved) | File is packages/reporting/src/lib/reports/clientScope/reportClientScope.ts, resolveClientReadScope(resourceType:'client') at 58-64, one rule set mapped to all tables at 69-90. |
| F006 | clientOutOfScopeError returns null for client users | present | reportingActionErrors.ts:87-97, line 93. getHoursByServiceType/getRemainingBucketUnits/getUsageDataMetrics accept the caller clientId and have no portal own-client check; getRecentClientInvoices has its own at 46-63. |
| F007 | getTicketAgingReport ticket rows | partial / verifyFirst | Now runs through clientScopedTenantDb (client narrowing only). Still reports:read only (assertCanReadReports 155-162), no createTicketReadScope, no redaction of oldest-open rows. |
| F008 | acceptClientQuote not bound to content | present (moved) | Now delegates to decideQuote (quoteDecisionService.ts) with portal_user actor; no fingerprint. Email-link path (quoteLinkDecisionService.ts:252-282) is the working reference and the `content_fingerprint` column exists on quote_decisions (migration 20261101130200). Sent quotes remain editable (quoteActions.ts updateQuote/updateQuoteItem). |
| F009 | getRecentActivity financial entries | present | dashboard.ts:303-564, invoices 378-400, quotes 420-428. Only a project-read role gate exists (320). |
| F010 | getClientQuotes exposes unsent quotes | present (moved) | client-billing.ts:482-514, filter at 505; authorizePortalUserForQuote excludes only draft/template (quoteDecisionService.ts:108). |
| F011 | getClientQuoteById whole aggregate | present (moved) | client-billing.ts:516-585 returns Quote.getById result. publicQuoteView.ts says there is no client-facing projection for the portal action and provides allow-lists to build one. |
| F012 | getCurrentUsage no permission, SELECT * | present (moved) | client-billing.ts:1146-1200. |

Additional observations while tracing (turned into extra features, all `verifyFirst` where uncertain):
- F016: the quote LIST also returns `q.*` (includes internal_notes).
- F015: getClientPortalAutopayProfile calls getAutopayProfileOverview(tenant, billingProfileId) with no ownership check; other payment actions already check ownership but not billing-read.
- F019: getDashboardMetrics returns an invoice-state count to any contact.
- F022: getRecentClientInvoices has no draft filter or billing permission for the portal branch (callers found are MSP screens; confirm).
- F023: appointment create/update/by-ticket paths validate only client ownership of the ticket.
- F020: sibling hand-written reports call clientScopedTenantDb with the client-derived scope only.

- (2026-11-12) Open Question 3 resolved: portal reject is fingerprint-bound server-side (T007). Open Question 2 given a pinned default permission mapping (time_entry:read for hours; billing:read for buckets/usage/recent invoices), to be verified against MSP screens (T012). Added T017 (draft exclusion for getRecentClientInvoices) and T018 (dashboard UI hides financial tiles/feed without error).

## Discoveries / Constraints

- `createTicketReadScope` (packages/authorization/src/ticketScopeAuthorization.ts) is the canonical "tickets this subject may read" predicate for non-list surfaces; it denies non-MSP principals and fails closed on resolution errors. A second copy of the module exists at ticketReadAuthorization.ts; check which one new code should import.
- `resolveClientReadScope` neutralizes non-client rules (`clientScopeOnly`), which is why a ticket-only restriction is invisible to it when called with resourceType `client`; resource-specific calls are the fix for F005.
- `hasClientBillingReadPermission` is a role-permission lookup (billing:read on the user's roles). Portal navigation uses the same check. It is the shared gate to use.
- Billing lib helpers are "dependency light on purpose"; reporting may be forbidden from importing billing (feature-to-feature lint). Decide the home of the shared portal identity helper before wiring reporting.
- Public quote projection drops item ids and quote id (opaque publicRef). The portal page needs real quote/item ids for optional-item selection, so the portal DTO is the public allow-list plus a short, explicit list of ids and tax preview fields; the fingerprint must be computed over exactly what the portal renders.
- Tests for portal billing actions are mostly mock-based (client-billing.quote.test.ts style). The plan's DB-backed tests should follow server/src/test/integration/billing/* and server/src/test/integration/authorization/reportsExportsClientScope.integration.test.ts.

## Commands / Runbooks

- Read current main without touching the checkout: `git fetch origin && git show origin/main:<path>`.
- Find report scope callers: `git grep -n "clientScopedTenantDb\|resolveReportClientScope\|clientOutOfScopeError" origin/main -- packages`.
- Coverage of this plan against its source cards: run the plan coverage script provided with the consolidation (every fingerprint must appear in features.json; every feature id must appear in a test).

## Links / References

- Source cards: see PRD "Source cards" table and `source-findings.md`.
- Existing shared pieces: `packages/billing/src/lib/clientPortalAccess.ts`, `packages/billing/src/services/publicQuoteView.ts`, `packages/billing/src/services/quoteDecisionService.ts`, `packages/billing/src/services/quoteLinkDecisionService.ts`, `packages/client-portal/src/actions/client-portal-actions/clientBillingProfileAccess.ts`, `packages/authorization/src/clientReadScope.ts`, `packages/authorization/src/ticketScopeAuthorization.ts`, `packages/reporting/src/lib/reports/clientScope/`.

## Open Questions

- See PRD "Open Questions" (post-send quote status set; per-action report permission; portal reject binding; location of shared identity helper).

- (2026-11-12) Review fixes: PRD reframed as a single PR (one boundary pattern, commit-ordered, no per-area shipping); F008/F018 now require locks and recompute inside the decision transaction (T023); F020 has a pinned per-report resource mapping and per-resource tests T015, T019-T022; T009 split so its UI half lives only in T018; F025 description punctuation fixed.
