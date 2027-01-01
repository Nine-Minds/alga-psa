# Contract report authorization: finding f1 and what is left of it

Card 91cfd037 · ticket alga-2026-0003772 · finding f1 from the review of PR 4321
Base: `origin/main` at `0e32eb5133`

## Summary

- **The reported defect was real at PR 4321 and is already fixed on main.** Commit `c9d9b2986f` (PR 4660, merged 2026-12-07) added an internal-only gate and client narrowing to all five actions.
- **No test runs those two guards together against these actions on a real database.** The card needs that regression test.
- **A related leak is still open on main.** A user restricted by a bundle rule on the `billing` resource, which is what the shipped "Finance Reviewer" bundle uses, sees every client's contract reports. The same leak affects both sibling cards.
- **One smaller gap:** the expiration report narrows by contract owner, not by assignment client.

The work is therefore a regression suite, one change to the shared report scope, and a two-table swap in one query. It does not need a new authorization layer.

## 1. Defect confirmation

### At PR 4321 (`e0e0603010`)

`getContractRevenueReport` checked `billing:read` and then read through plain `tenantDb`. Client Admin and Client Finance hold a client-side `billing:read` by default (`server/migrations/utils/permissions/catalog.cjs`), and `hasPermission` accepts it for a portal user. The finding is correct for that revision.

### On main

Each action in `packages/billing/src/actions/contractReportActions.ts` now makes three checks before reading rows:

1. `hasPermission(user, 'billing', 'read')`.
2. `reportAccessRefusal(user, tenant, 'contract-reports', knex)`, which refuses any `user_type` other than `internal`, then checks product, plan and permission.
3. `clientScopedTenantDb(...)`, which narrows the root table of every query for a restricted user.

### Probe results

A throwaway integration test ran the real actions, RBAC, gate, bundles and Postgres; only the session was stubbed. It was not committed. "Guards off" replaces checks 2 and 3 with pass-throughs to reproduce the old behaviour. Client A is in the restricted users' portfolio and client B is not.

| Viewer | Guards off | Main today | Wanted |
| --- | --- | --- | --- |
| Portal user with client `billing:read` | A and B | refused, all 5 actions | refused |
| Internal, no `billing:read` | not run | refused, all 5 | refused |
| Internal, unrestricted, `billing:read` | not run | A and B | A and B |
| Internal, portfolio rule on `client` | A and B | A only, except the expiration gap below | A only |
| Internal, portfolio rule on `billing` | not run | **A and B, all 5 actions** | A only |

### Audit of every exported action

There are five exported actions. Utilization is a column of the bucket report, not a separate action.

| Action | Portal user | Rule on `client` | Rule on `billing` | Notes |
| --- | --- | --- | --- | --- |
| `getContractRevenueReport` | refused | narrowed | **leaks** | YTD helper takes the scoped handle; valuations are keyed by scoped assignment ids |
| `getContractExpirationReport` | refused | narrowed by `contracts.owner_client_id` | **leaks** | see gap 2 |
| `getBucketUsageReport` | refused | narrowed by `client_contracts.client_id` | **leaks** | `readBucketPeriod` is keyed by scoped rows |
| `getHourBlockUsageReport` | refused | narrowed by `hour_blocks.client_id` | **leaks** | |
| `getContractReportSummary` | refused | narrowed | **leaks** | totals only, but across all clients |

### Gap 1: rules on `billing` are ignored (fix here)

`resolveReportClientScope` (`packages/reporting/src/lib/reports/clientScope/reportClientScope.ts`) resolves only `resourceType: 'client'`. The bundle catalog also offers `billing`, and the `finance-reviewer` starter bundle contains only `billing` rules with the `client_portfolio` template (`packages/authorization/src/bundles/starterBundles.ts`). Quotes honour that rule (`quoteActions.ts`, resource type `billing`). Reports do not.

### Gap 2: expiration narrows on the wrong column (fix here)

The query is rooted at `contracts`, so it narrows on the owner while each row belongs to an assignment. In the probe, a contract owned by A but assigned to B appeared for a viewer limited to A. `assertContractOwnedByClient` blocks creating that mismatch when a contract is assigned, but no database constraint does. I did not audit every writer. This workspace's database has no assignments, so it says nothing about how common mismatches are.

## 2. Shared helper and the sibling cards

**Do not add a new billing helper.** The shared one exists and all three files already use it: `reportAccessRefusal` for principal, product, plan and permission, plus `clientScopedTenantDb` or `clientOutOfScopeError` for narrowing. A billing-only wrapper would be a second copy. Extend the shared scope instead.

### Change

- Add `scopeResources` to `resolveReportClientScope`, `clientScopedTenantDb` and `clientOutOfScopeError`. It lists the bundle resources whose rules apply and defaults to `['client']`.
- Export `BILLING_REPORT_SCOPE_RESOURCES = ['client', 'billing']`.
- Resolve each resource with one shared request cache and combine them with AND. The report is narrowed if any of them narrows, and a rule on one resource can never widen another.
- Declare `scopeResources` on the billing entries in `reportCatalog.ts`. `assertReportAccess` reads it, so unrestricted-only reports refuse these users without edits to their actions.
- Evaluate restriction per catalog entry in the hub and in scheduled reports. Otherwise the hub would list Profitability and then refuse to open it.

### Denial or scoping, by action

Portal users are denied everywhere. No client portal screen uses these actions.

| Action | Restricted internal user | Reason |
| --- | --- | --- |
| Five contract report actions | client-scoped | every row has a client |
| Profitability: summary, client, agreement, ticket (8cc19f6a) | denied | built from raw SQL with no root table to narrow |
| `getSpendByBillingProfile`, `getChargesForBillingProfile` (61b42ff5) | allowed only for a client in scope | the caller names one client |

### Status of the siblings on main

The probe also called `getProfitabilitySummary` and `getSpendByBillingProfile`. The other profitability actions share the same gate, and `getChargesForBillingProfile` shares the same refusal function; those were read, not run.

- Portal users are refused by both. The spend probe stopped at its own permission check because the portal role lacks `billing_profile_report:read`.
- A user with a rule on `client` is refused by both, for client B in the spend case.
- A user with a rule on `billing` is **allowed** by both, including spend for client B.

### Split of work

This card owns the shared change and lands first. 8cc19f6a then needs only its own tests. 61b42ff5 needs its tests and one argument to `clientOutOfScopeError`. Neither should add a helper. Their officers should confirm this against their own findings; I have not read those cards' plans.

## 3. Files to change

| File | Change |
| --- | --- |
| `packages/reporting/src/lib/reports/clientScope/reportClientScope.ts` | `scopeResources`, AND across resources |
| `packages/reporting/src/lib/reports/clientScope/narrowedTenantDb.ts` | pass the option through |
| `packages/reporting/src/actions/report-actions/reportingActionErrors.ts` | same, for `clientOutOfScopeError` |
| `packages/reporting/src/catalog/reportCatalog.ts` | declare the resources on billing entries |
| `packages/reporting/src/catalog/{assertReportAccess,resolveReportSubject,reportAccess}.ts` | evaluate restriction per entry |
| `packages/reporting/src/lib/schedulable/reportAccess.ts` | same, for scheduled reports |
| `packages/billing/src/actions/contractReportActions.ts` | pass the billing resources in five places; root expiration at `client_contracts as cc` |
| `packages/billing/src/actions/arAgingReportActions.ts` | pass the billing resources; same leak by reading, not probed |
| Tests | section 4, plus the enforcement contract test and mocks that pin the old signatures |

No migration, new permission or translation key.

### Compatibility and UI risks

- **Some staff will see less.** Anyone restricted only through `billing` drops from all clients to their portfolio, and loses Profitability and Deferred Revenue. This is the intended fix and needs a release note.
- **Closed bundles that do not name `billing`**, such as "Single-client technician", will match no rows. Today a holder with `billing:read` sees their own clients. See decision 2.
- **Unrestricted users see no change.** Tenants with no published bundle assignment still pay one cached lookup.
- **Expiration output is unchanged** wherever owner and assignment client agree.
- **Screens already handle a refusal** (`billingReportRefusal.test.tsx`).
- **Scheduled reports** call the same actions, so restricted recipients also get narrower output.

## 4. Test plan

New file: `server/src/test/integration/contractReportAuthorization.integration.test.ts`. It uses real Postgres, RBAC, gate and bundles, and stubs only the session. Existing suites stub the gate open, so they cannot catch its removal.

**Fixture:** clients A and B, each with an active contract (`is_template: false`; the column defaults to true and the report would skip it), a bucket, an hour block and a sent invoice with different amounts. A third contract is owned by A and assigned to B.

| # | Viewer | Expected | On main now |
| --- | --- | --- | --- |
| 1 | Client Admin with `billing:read` | refused by all five, no rows | passes |
| 2 | Client Finance with `billing:read` | refused by all five, no rows | passes |
| 3 | Internal without `billing:read` | refused by all five | passes |
| 4 | Full MSP admin | A and B, with exact MRR, YTD and counts | passes |
| 5 | Portfolio rule on `client` | A only; summary equals A's figures | **fails** on expiration |
| 6 | Portfolio rule on `billing` | same as 5 | **fails** on all five |
| 7 | Rules on both, different portfolios or selections | only clients allowed by both | **fails** |
| 8 | Restricted user with an empty portfolio | no rows, zero totals | passes for a `client` rule, **fails** for `billing` |

**Showing failure first**

- Cases 5 to 8: run on the unmodified branch and record the failures, then apply the fix.
- Cases 1 and 2 cover the original finding, which main already fixes. Show they can fail by removing the `reportAccessRefusal` lines locally, recording the failure, and restoring them. State this plainly in the review guide.

**Unit tests:** AND semantics and the default in `clientScope.test.ts`; Profitability refused and unlisted for a `billing`-restricted user; a contract test that every billing catalog entry declares the billing resources.

**Local run:** set `TEST_DB_NAME` to a private name, `DB_HOST=127.0.0.1` and `DB_PORT=5432`. The suite drops and recreates that database.

## 5. Decisions and follow-ups for Human Review

### Decisions

1. **Fix gap 1 on this card?** Recommended: yes. The finding names client-restricted internal users, and this is that failure through a second route. The alternative is to ship only the tests and open a new card, which leaves the leak open.
2. **Closed bundle that does not name `billing`:** show nothing, or keep showing the user's own clients? Recommended: show nothing. The bundle's description says billing is denied. An explicit refusal would be clearer than an empty report but is extra work.
3. **Fix gap 2 here?** Recommended: yes. It is a small change that matches the bucket report.
4. **Severity:** the portal exposure is closed on main from 2026-12-07. Whether deployed or self-hosted versions still contain it, and whether to notify anyone, is not established here.

### Follow-ups, not in this card

- `FinancialService` AR aging (REST) resolves only the `client` scope. It probably has gap 1 and was not tested.
- Other report actions that read billing data but sit outside the billing catalog entries, such as `getRecentClientInvoices`, need the same check.
- Contract and invoice screens outside reports were not audited for `billing` rules.
- Consider a check for assignments whose client differs from the contract owner.
