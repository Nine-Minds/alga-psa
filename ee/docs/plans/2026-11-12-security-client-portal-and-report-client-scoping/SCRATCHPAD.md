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

## Draft implementation evidence

Baseline: `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. The workspace plan revision is `pl-1c8eaa2d@1`. The source findings file is byte-for-byte identical to the board copy.

| Features | Baseline finding and draft disposition | Behavioral evidence |
| --- | --- | --- |
| F001, F023, F024 | Booking candidates already filtered by `ticket:read` and board/contact visibility before the limit in `appointmentRequestActions.ts:1657–1677`. Create, update and lookup still used client ownership alone at lines 438–448, 875–887 and 1805–1816. The portal read query now supplies the same visibility filter to all four entry points and the ticket list/details. The separate ticket mutation gate keeps its narrower rules for shared workspace tickets. | T010 and T016 |
| F002, F003, F013–F015 | Confirmed on `account.ts:364–521`. An unrestricted profile list previously let overview and disable reach the bridge without proving ownership. Every covered payment action now requires billing read, binds the resolved client and tenant in its queries, and applies profile grants. Hosted setup completion checks billing permission before looking up Stripe's session metadata and checks the owned, permitted profile before the completion call. | T001–T003, T016 |
| F004 | Already resolved by `a5761e155d`, which removed `fetchClientsForDropdown`. At baseline, `CreditsTable.tsx:234–251` uses `ClientPicker` via `MspClientTagsProvider.tsx:10,31`. `packages/clients/src/actions/clientPickerActions.ts:25–37` requires MSP `client:read` and applies scoped search. The MSP guard verifies `internal` at `packages/clients/src/lib/authHelpers.ts:22–40`. | T011 exercises the replacement |
| F005, F007, F020, F021 | Confirmed the original planner only resolved `client:read` scope and ticket aging only required `reports:read`. Registry reports and the native reports in the plan declare their root resources. The planner intersects client and resource scopes, validates declarations on its fast path, and uses the canonical ticket scope for ticket roots and email message ticket anchors. Time-entry and project scopes use the shared SQL authorization compiler. Ticket aging redacts its detail projection. | T013–T016 and T019–T022 |
| F006, F022, F025 | Confirmed the general reporting guard waived client scoping for portal callers. Recent invoices already compared client IDs at `getRecentClientInvoices.ts:55–69` but preferred a cached session client ID over the session contact and skipped billing permission and draft exclusion. The shared guard uses the session contact and checks each pinned resource permission. MSP-only hours and bucket reports remain internal-only as at `getHoursByServiceType.ts:44–46` and `getRemainingBucketUnits.ts:55–57` on the baseline. | T012, T016, T017 |
| F008, F018 | Confirmed neither portal decision bound the reviewed content. Both now submit the fingerprint and compare inside the decision transaction after locking the owned quote and then the items. Optional selections, decision writes and acceptance side effects follow the comparison. Portal decision authorization does not run expiry writes on this path. The normal MSP line edit actions lock the quote before modifying lines and recalculating totals. | T007, T008, T016, T023 |
| F009, F019 | Baseline `dashboard.ts:354,405,449` already suppressed financial feed queries without billing read. Metrics also suppressed the invoice query at lines 218 and 256, but returned a zero invoice count. The capability now controls omission, the prepaid billing widget and feed rendering, and quote activity observes the stricter publication predicate. | T009, T018 |
| F010, F011, F016, F017 | Publication gap confirmed. Serialization claims were stale in part: baseline `client-billing.ts:525,595` applied the existing portal list/detail allow-lists. The draft selects published list columns in SQL and builds the detail from billing's public field lists plus required portal preview inputs. The query requires `sent_at` and a sent or post-send state. Service discount matching uses quote-local references. Downloads select client-visible PDFs. | T005, T006, T016 |
| F012 | Baseline `client-billing.ts:1301–1304` already required billing read and denied profile-restricted users access to the organization-wide usage response. The broad selects remained at lines 1310 and 1322. The draft keeps that access rule and replaces the broad reads with explicit usage and catalog fields. | T004 |

### Permission and lifecycle decisions

- Reporting uses the existing pinned permission mapping. The MSP contract-line dashboard calls all four actions in `ClientContractLineDashboard.tsx:262,285,314,340`. The permission catalog describes `time_entry:read` as MSP time-entry access and `billing:read` as access to billing documents and contracts in `server/migrations/utils/permissions/catalog.cjs:103–104,376`.
- Deferred revenue reads client credit and prepaid billing ledgers. Its allocation query also reads `time_entries.work_date` to attribute a burn to the correct month, so it declares and requires `time_entry:read` alongside billing and reports. It does not issue independent ticket or project data queries. The date lookup uses the time-entry scope and the ledger rows use the billing scope.
- A sent timestamp distinguishes published terminal states from quotes cancelled or archived before publication. Portal readers can still see sent, accepted, rejected, expired, converted, cancelled, superseded and archived quotes with that timestamp. The public email-link channel keeps its existing authorization and fingerprint flow.
- PostgreSQL confirms that `quote_decisions.content_fingerprint` already exists and is nullable. The definition is in `server/migrations/20261101130200_add_content_fingerprint_to_quote_decisions.cjs:8`. There is no schema change.

### Review order

1. Follow `Quote.getPublishedByClient` in `packages/billing/src/models/quote.ts:132` through the comparison in `quoteDecisionService.ts:368`. T023 observes the SQL order while a second transaction holds an item lock.
2. Follow `resolveReportClientScope` and the declarations in helpdesk, project hours and deferred revenue. Check email's left join to scoped messages and the intersection over project-linked time entries.
3. Follow `resolvePaymentClient`, `findPortalPaymentMethod` and `assertPermittedBillingProfile`. Check the ownership test with an unrestricted profile list and the narrowing test with an explicit profile grant.

### Final draft adjustments

- Payment actions check ownership first. An owned profile outside the contact's grants keeps the existing restriction error. An unowned profile or payment method uses the unavailable or not-found response. The payment fixture checks denied bridge calls and verifies persisted deletion and default-selection state.
- The quote details and standalone location action share `loadPortalQuoteLocations`. The projection selects active, referenced locations within the quote's client. The DB fixture includes an unrelated location and an address contact field that must stay out of the response.
- Report engine metrics require a resource declaration and registered table metadata even for an unrestricted viewer. The planner test covers both omissions before data execution. Deferred revenue tests use a time entry whose work date and allocation creation date fall in different months. They exercise each resource restriction independently and check the time-entry permission denial.
- The live report actions and scheduled-delivery authorization share the native report resource declarations in the catalog. Scheduled delivery retains its unrestricted-scope requirement for a tenant-wide document rendered as the owner. This now covers a recipient's resource-only restriction as well as a client restriction. The schedule regression verifies a ticket-restricted recipient is refused.
- The invoice balance and Citus SQL-shape tests grant billing read in their MSP fixtures. The roster test grants time-entry read and still exercises the cross-employee refusal.
- The account invoice action outside this plan remains tracked in `server/src/test/unit/product/support/knownCommercialReads.ts`. The two per-client MSP-only reports retain their baseline principal restrictions. The plan checklists retain their draft status.

### Test evidence

| Plan tests | Behavioral assertions |
| --- | --- |
| T001–T003 | `quoteDecisionService.integration.test.ts` uses separate clients in one tenant and two profiles in the caller's client. It verifies billing denial, foreign ownership denial, profile grants, bridge suppression, and persisted payment state. |
| T004 | The same DB suite checks permission denial and inspects the serialized usage/catalog allow-list with commercial fields present in the source row. |
| T005–T006 | The DB suite checks unpublished list, detail, PDF and location behavior, published and post-publication visibility, optional item IDs, tax preview, and safe serialization. `client-billing.quote.test.ts` also pins the exact list keys and the supported detail and location fields. |
| T007–T008 | The decision DB suite checks missing and stale fingerprints for both actions, unchanged quote/items, and absence of decision rows and hooks. `QuoteDetailPage.decision.test.tsx` checks both submissions and refetch behavior after the localized action response. |
| T009, T018 | `dashboard.visibility.test.ts` observes omitted financial queries and payload fields, with positive permission cases. The decision DB suite exercises real financial queries and EUR serialization. `ClientDashboard.billing.test.tsx` checks the capability-driven UI and retained non-financial tiles/activity. |
| T010 | `appointmentRequests.integration.test.ts` uses same-client hidden-board and other-contact tickets and exercises candidates, create, update and lookup. The complete appointment suite also covers authorized booking and updates. |
| T011 | `reportsExportsClientScope.integration.test.ts` tests the replacement picker with portal, denied MSP, unrestricted MSP and bundle-scoped MSP callers. The baseline CreditsTable route and scoped picker sources are cited above. |
| T012, T017 | `quoteDecisionService.integration.test.ts` exercises same-tenant foreign and unresolved portal identities, resource permissions, the preserved MSP-only boundaries, and invoice status visibility on both principals. |
| T013–T015 | `reportsExportsClientScope.integration.test.ts` compares ticket aggregates to permitted ticket rows, checks detail redaction and read-denial, tests conflicting client and ticket scopes, and records the unrestricted planner's single probe and typed refusals. |
| T016 | The full four DB suites cover portal billing, quote decisions, the email-link path, ticket appointment workflows and reports/exports. The unit and component runs cover portal billing/tickets, picker and MSP contract-line views, dashboard and report regressions. |
| T019–T021 | `reportsExportsClientScope.integration.test.ts` tests both time utilization reports, provider passthrough and scoped email messages, and project and time-entry rules independently. |
| T022 | The same suite tests deferred-revenue billing scope, time-entry scope and time-entry permission. Its planner refusal coverage tests undeclared resource roots. Billing and time-entry totals change independently on the same fixture. |
| T023 | `quoteDecisionService.integration.test.ts` holds an item lock in a second transaction, observes the decision's quote lock followed by the item lock, commits a changed price, and verifies the later read, changed outcome and absence of writes. |

### Verification runs

- Four Vitest integration suites passed all 111 tests against PostgreSQL with the combined CE and EE migrations. The EE ledger exists in this schema, so the payment test checked the foreign autopay row as well as the denied bridge calls. The final draft also passed all 111 against the CE-only schema.
- The two picker integration suites passed all 12 tests on the workspace's PostgreSQL port. An earlier mixed unit run picked up these files with the local default port, where no test PostgreSQL was listening. The dedicated run corrected the connection and exercised both suites.
- The corrected reporting and component run passed 673 tests across 51 files. Portal billing, ticket, and dashboard regressions passed 201 tests across 24 files in the initial pass. The final ticket visibility suite passed 37 tests and the final quote, dashboard and MSP contract-line component checks ran in the 673-test pass.
- The full server TypeScript check passed with an 18 GiB Node heap after the 10 GiB attempt exhausted its heap. The TypeScript check rooted at every changed production file also passed. AssemblyScript outputs were current. The isolated `nx build-deps server` run passed all 74 tasks. ESLint reported 0 errors and 599 warnings across the changed TypeScript files. The Citus SQL guard, Citus invoice join regression, translation validation and diff whitespace checks passed. The integration database is PostgreSQL without the Citus extension.
- The plan inventory check matched all 12 source fingerprints, all 25 feature IDs and all 23 test IDs. The repository PRD, feature list, test list and source findings matched the attached copies byte for byte. All five repository plan files are tracked.
- Permission, read-authorization and write-admission coverage contracts passed. The permission and read contracts dropped eight payment and three appointment exceptions each. The two related appointment commercial-read exceptions were also removed.
- The isolated enterprise webpack build passed at `bda1faa26f` using the CI prebuilt dependencies and an 18 GiB Node heap. It completed compilation, generation of all 78 static pages, and deployment trace collection, then exited zero. The source-mode Turbopack attempts were superseded by this build after rising memory use. Neither build started the application server.

### F005/F021 review follow-up

- The hand-written report facade requires a root-to-resource declaration and validates roots even when the viewer has no restrictions. Empty declarations are reserved for approved lookup tables and cannot exempt client-owned data. The engine uses the same validation for registry reports.
- Warranty aging declares the asset resource. Its rows, warranty buckets and distinct-client totals use the same scoped root. The asset-only regression assigns a real bundle rule while leaving client access unrestricted, then checks both the restricted and unrestricted views.
- The AR action and REST endpoint share the catalog's invoice mapping. The related contract, SLA, survey, opportunity and inventory report entry points now declare the roots they query. Scheduled access can use the same catalog declarations. Authorizing an explicit client identity still works without a report root declaration.
- Follow-up verification passed 998 reporting and caller regression tests, 20 report/export database tests, 16 warranty and ghost-usage database tests, 34 AR aging tests, 27 SLA report tests and 4 loaner checkout tests. The server TypeScript check and Citus SQL guard passed. The app server remained stopped.

### CSAT project scope review follow-up

- CSAT invitations and responses declare both ticket and project resources. Each linked subject contributes its scope to the survey root. Project-linked rows require `project:read` and use the canonical project SQL adapter. Nullable subject predicates preserve eligible surveys without the corresponding link.
- The project predicate runs before detail selection, invitation and response aggregation, and technician lookup or filtering. Both scheduled CSAT reports use the same resource declarations and refuse tenant-wide delivery when the project's read scope narrows the owner or recipient, including when the project grant is absent.
- PostgreSQL verification passed all 23 report/export integration tests. The new cases exercised a real project-only bundle with open client access, an absent project grant, eligible ticket responses, both invitation and response aggregates, technician filters and options, and scheduled access for both CSAT reports. The 758 reporting and survey regressions, full server typecheck and Citus SQL guard passed.

### PR #5156 report authorization repair

- Ghost Usage requires both `inventory:read` and `ticket:read` in the shared catalog. The live action retains the canonical ticket predicate on the funnel, candidates and worklist. Ghost Usage, SLA breach details and Ticket Aging use the same per-ticket decision and field projection before creating their response DTOs. Ghost Usage also removes the free-text AI reason on redacted tickets because it can quote hidden information. The CSV builder reads those projected rows. SLA breach aggregates still refuse ticket redaction policies, since the aggregate query groups and counts unprojected fields.
- Raw Profitability reads invoice and ledger facts, agreements, labor, and ticket and project records. The unrestricted-only gate now checks billing, contracts, time-entry, ticket and project scope as well as client scope. Spend applies billing and contract scope to the selected client before the totals or charge detail query. The scheduled owner check and independent recipient qualification consume the same catalog declaration for the chosen client. A tenant-wide Ghost Usage or Profitability schedule requires unrestricted scope for each principal.
- The 11 new report-scope cases reproduced on `80d9f4a575` against disposable PostgreSQL. The cases cover a missing ticket grant, ticket field projection, billing-only scope, and separate scheduled owner and recipient checks.

#### Contract-line dashboard role evidence

In a PSA workspace, open **Clients > client details > Billing dashboard**. The route loads the client through `getClientById`, and the client screen loads contacts for the selected client. `ClientDetails.tsx` includes the Billing dashboard tab on PSA and excludes it on AlgaDesk. The tab has no additional role gate. Each section in `ClientContractLineDashboard.tsx` calls its own reporting action and handles a returned permission refusal.

The table reflects the PSA role identities in `server/migrations/utils/permissions/roleGrants.cjs`, the current grants in `catalog.cjs` in the same directory, and the developer seed in `server/seeds/dev/46_roles.cjs`. The test loads the grants from PostgreSQL through the production RBAC implementation.

| PSA staff role | Client and contact read | Hours by service type (`time_entry:read`) | Remaining bucket units, usage metrics, recent invoices (`billing:read`) |
| --- | --- | --- | --- |
| Admin | Yes | Yes | Yes |
| Finance | Yes | Yes | Yes |
| Project Manager | Yes | Yes | Yes |
| Technician | Yes | Yes | No |
| Dispatcher | Yes | Yes | No |
| Manager (legacy or dev-seeded) | Yes | Yes | No |

The named test in `server/src/test/integration/remainingBucketUnits.integration.test.ts` creates a disposable PSA tenant, seeds the existing role identities, and applies the permission catalog with `syncPermissionCatalog`. It assigns one MSP role per test principal. The only authentication substitution supplies the current test user, while permission lookup and the client and report queries run against real tables. The populated client has a 60-minute billable ticket entry, a 600-minute retainer with 240 used and 60 rolled over, 7 units of service usage, and invoice `STAFF-INV-1`. The window is March 2026 and the bucket is read as of March 15. Finance and Project Manager both received the client and all four sections, including 420 remaining minutes. Technician, Dispatcher, and Manager received the client and hours with three billing refusals. Removing the Finance role's existing time-entry read grant in the disposable tenant refused hours while leaving the other three sections readable. All 8 tests in the file passed.

Run from the repository root using the workspace PostgreSQL service. The role suite creates and drops its own randomly named fixture database.

```bash
(
  cd server
  export CI=1 DB_HOST=127.0.0.1 DB_PORT=5432 DB_USER_ADMIN=postgres DB_USER_SERVER=app_user
  export DB_PASSWORD_ADMIN="$(cat ../secrets/postgres_password)"
  export DB_PASSWORD_SERVER="$(cat ../secrets/db_password_server)"
  ../node_modules/.bin/vitest run --maxWorkers=1 --no-file-parallelism --coverage.enabled=false \
    src/test/integration/remainingBucketUnits.integration.test.ts
)
```

For visual review in a separately authorized review session, use the seeded Finance or Project Manager staff login in a PSA workspace with an active contract and current bucket period. Seed a billable time entry and nonzero service usage inside the chosen date range, and a recent invoice on that client. Confirm all four sections as that staff user. Repeat as a Technician on the same client to check the hours result and the three billing refusals. The dev user-role seed maps `queenhearts` to Finance, `madhatter` to Project Manager and `scarecrow` and `tinman` to Technician.

#### Repair verification

- PostgreSQL coverage uses disposable test databases. The workspace DB runner passed 17 tests across Ghost Usage, warranty aging, and scheduled PDF/CSV delivery. Profitability passed 14 populated report tests and Spend by billing profile passed 5 totals, drill-down, comparison and permission tests. The Citus SQL guard passed. The PostgreSQL fixture did not load Citus.
- The workspace server was running at intake. The existing user source-reconciliation timer briefly restarted it after the first stop. The user timer and reconciliation service were stopped and the card's dev-server service suspended. The app remained stopped after that intervention. No application or review server was launched for verification.
- The repaired CE report/export and SLA breach suites passed all 46 tests. The CE+EE schema run passed all 34 report/export, 53 appointment and 22 quote-link cases. The quote-decision suite passed all 18 cases on a separate CE+EE run with `--testTimeout=60000`. One quote eligibility test had reached the 20-second deadline in the concurrent run.
- The AR aging and two client-picker database suites passed all 46 cases in their combined run. The unit and component selection passed 1,290 tests in 115 files, including catalog enforcement, schedule access and actions, the schedule send handler and adapters, portal visibility and billing, and the contract-line dashboard component. The read-authorization coverage contract passed 5 tests in a separate run.
- For the integration results, use the environment in the role test command above and set `TEST_DB_NAME` to a dedicated test database. Run `vitest run --maxWorkers=1 --no-file-parallelism --coverage.enabled=false` with the files below, relative to `server/`. For the CE+EE pass, point `TEST_MIGRATIONS_DIR` at the merged CE and EE migrations directory.
  - `src/test/integration/authorization/reportsExportsClientScope.integration.test.ts`
  - `src/test/integration/reports/slaBreachRateReport.integration.test.ts`
  - `src/test/integration/billing/profitabilityReporting.integration.test.ts`
  - `src/test/integration/billing/billingProfileSpendReport.integration.test.ts`
  - `src/test/integration/quoteDecisionService.integration.test.ts`
  - `src/test/integration/quoteLinkDecision.integration.test.ts`
  - `src/test/integration/appointmentRequests.integration.test.ts`
  - `src/test/integration/clientPickerPerfE.readShapes.integration.test.ts`
  - `src/test/integration/clientPickerPerfE.listLogos.integration.test.ts`
  - `src/test/integration/reports/arAgingReport.integration.test.ts`
- For the workspace DB results, add `--config vitest.workspace-db.config.ts`, export `REQUIRE_DB=1`, and set `TEST_DB_NAME` and `DB_NAME_SERVER` to the same disposable name containing a `test` segment. Select `../packages/inventory/src/lib/ghostUsage.db.test.ts`, `../packages/reporting/src/actions/assetReportActions.db.test.ts`, and `src/test/integration/reportScheduleDelivery.db.test.ts`.
- In the isolated build checkout, `npm run build:assemblyscript` and `NX_DAEMON=false NX_LOAD_DOT_ENV_FILES=false npx nx build-deps server --parallel=2` passed. Nx completed 74 tasks, including 19 cached tasks. `NODE_OPTIONS=--max-old-space-size=18432 npm run typecheck` passed from `server/`.
- The first isolated Enterprise webpack run exhausted the build worker's 18 GiB Node heap. The typecheck used that same heap size successfully. The production build was retried with a 24 GiB Node heap.
- The second run also failed during V8 young-object promotion. The third run set a 16 MiB semi-space size and collected build traces in a separate worker. A startup probe confirmed a 24,624 MiB heap limit in the webpack worker.
- The third webpack run reproduced the V8 failure near 17 GiB of live heap. The isolated Enterprise Turbopack build passed with the same prebuilt dependencies. It compiled in 8.2 minutes, generated all 78 static pages, wrote `BUILD_ID`, and exited zero. A temporary 16 GiB swap file let the fallback complete and was removed afterward. The production command from `server/` was:

```bash
EDITION=enterprise NEXT_PUBLIC_EDITION=enterprise USE_PREBUILT=true \
  NEXT_BUILD_CPUS=1 ALGA_TURBOPACK_BUILD_CACHE=1 NEXT_TELEMETRY_DISABLED=1 \
  NEXT_DIST_DIR=.next-report-auth-repair-turbo NODE_OPTIONS=--max-old-space-size=24576 \
  ../node_modules/.bin/next build --turbopack
```

#### Profitability ticket grant review follow-up

- The Profitability catalog entry requires `billing:read` for financial data and `ticket:read` for ticket details. The shared gate applies to the live actions and to scheduled owners and recipients. Profitability still requires unrestricted row scope.
- All three missing-ticket-grant cases reproduced against the preceding catalog. The live action returned populated ticket rows, and scheduled access accepted both the owner and the recipient in their respective cases. The repaired run passed 303 tests across the full report/export integration suite, catalog, scheduling, hosted runner, and send-handler coverage. The existing billing-only scope cases passed. The new cases also verified populated ticket details for an authorized reader and showed that an authorized recipient still qualifies when a second recipient lacks ticket read.
- The separate Profitability arithmetic suite passed all 14 tests. Run the focused checks with `vitest run` using the disposable PostgreSQL settings above. The selected files and directories were `src/test/integration/authorization/reportsExportsClientScope.integration.test.ts`, `src/test/integration/billing/profitabilityReporting.integration.test.ts`, `../packages/reporting/src/catalog`, `../packages/reporting/src/lib/schedulable/reportAccess.test.ts`, `../packages/reporting/src/actions/reportScheduleActions.behaviour.test.ts`, `src/lib/jobs/handlers/hostedRunners.test.ts`, and `src/test/unit/jobs/reportScheduleSendHandler.test.ts`.
