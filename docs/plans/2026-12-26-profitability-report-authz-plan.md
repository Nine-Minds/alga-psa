# Design: client scope on the profitability report (alga-2026-0003777)

Security finding f2 (high) from PR #4321, `profitabilityReportActions.ts#getFactBundleForAction`.
Code references are to `origin/main` at `0e32eb5133`.

## Summary

- **The reported hole was real at the reviewed merge** (`e0e0603010`, 2026-11-13) and **is mostly closed on
  main**. PR #4660 (`af9b98bcb0`, merged 2026-12-07) added the report catalog gate; commit `c9d9b2986f` wired it
  into this action. Client-portal users are refused, and so are staff restricted by a `client` bundle rule.
- **One case from the finding is still open.** Staff restricted by a `billing` bundle rule, with no `client`
  rule, still get every client's revenue, cost and margin. The shipped "Finance Reviewer" starter bundle has
  exactly this shape.
- **No test runs the real gate and these actions together.** Every profitability suite stubs the gate open.
- **Proposal:** teach the existing gate about `billing` rules. Do not add a new check to each action. Add a
  real-Postgres regression suite.

## 1. Defect confirmation

### What the gate does now

`getFactBundleForAction` (`packages/billing/src/actions/profitabilityReportActions.ts:1410`) checks
`billing:read`, then calls `reportAccessRefusal(user, tenant, 'profitability', knex)` before `fetchFacts`.
`assertReportAccess` (`packages/reporting/src/catalog/assertReportAccess.ts`) refuses non-internal users, wrong
product, low tier, missing permission and, because `profitability` is `unrestricted-only`, any viewer whose
client scope is narrowed.

### Observed on real Postgres

A throwaway probe (not committed) ran all four actions with real roles, permissions, bundles and
`hasPermission`. Session, product and tier were stubbed. Client A had 1000 cents of revenue, client B 2000.
"Gate open" stubs only `reportAccessRefusal`, which reproduces the code before `c9d9b2986f`.

| Caller | Gate open | Main today |
| --- | --- | --- |
| Portal Admin of A, `billing:read` | A and B | refused, `access.internalOnly` |
| Portal Finance of A, `billing:read` | A and B | refused, `access.internalOnly` |
| Staff, bundle rule `client:read` = A | A and B | refused, `clientScopeRefused.raw_sql` |
| **Staff, bundle rule `billing:read` = A** | A and B | **A and B: still open** |
| Staff without `billing:read` | refused | refused |
| Unrestricted MSP Admin | A and B | A and B (correct) |

The fixture had no ticket facts, so `getTicketProfitability` returned an empty list wherever it was allowed. Its
refusals were observed; its leak was not. The regression suite must seed ticket labor.

### Why the billing rule is missed

`resolveReportClientScope` (`packages/reporting/src/lib/reports/clientScope/reportClientScope.ts:54`) always
resolves `resourceType: 'client'`. `billing` is a separate resource that a bundle can name
(`packages/authorization/src/bundles/catalog.ts`), and quote reads already enforce it (`quoteActions.ts:385`).
The `finance-reviewer` starter (`starterBundles.ts`) limits `billing:read` to `client_portfolio` and redacts
`internal_cost` and `margin`. It has no `client` rule, so the reports treat its holder as unrestricted.

### Sibling audit

These are the only callers of `getFactBundleForAction`, which is the only caller of `fetchFacts`:

| Export | Line | Caller-supplied filter | Gate |
| --- | --- | --- | --- |
| `getProfitabilitySummary` | 1438 | none | shared |
| `getClientProfitability` | 1448 | none | shared |
| `getAgreementProfitability` | 1532 | `clientId`, in memory | shared |
| `getTicketProfitability` | 1649 | `clientId`, `clientContractId`, in memory | shared |

The in-memory filters are drill-downs, not authorization. That is safe only while a restricted viewer is refused
before the facts load. Consumers are `ProfitabilityReport.tsx` and the scheduled runner
`server/src/lib/jobs/handlers/hostedRunners.ts`; both call these actions, so both pass the gate.

## 2. Mechanism

**Reuse the gate; add no new helper.** `createClientScopeContext` (packages/authorization) and
`assertMspContractBillingPermission` (packages/billing) solve nearby problems for other actions. Using either here
would create a second answer to "may this viewer run this report".

**Change:** let the report scope consider more than one resource.

1. `resolveReportClientScope` accepts `resources?: readonly ('client' | 'billing')[]`, default `['client']`. It
   resolves each through `resolveClientReadScope` with one shared request cache and **ANDs** them: narrowed if any
   is narrowed, and every predicate applies in `narrowAnchors`, `narrowTable` and `permitsClient`.
2. A pure helper `reportScopeResources(entry)` in `reportCatalog.ts` returns `['client', 'billing']` when the
   entry requires `billing:read`, otherwise `['client']`. Deriving it means a new billing report cannot forget it.
3. `assertReportAccess` passes that value. Profitability and deferred revenue are then fixed with no change to
   their actions.
4. `clientScopedTenantDb` and `clientOutOfScopeError` accept the same option.

### Internal-only versus client-visible

- **MSP-only, never for the portal:** profitability. It exposes labor cost and margin. A portal user is refused whatever their
  role grants, and `billing:read` in the portal means "my own invoices".
- **Client-visible:** the portal's own billing screens, which use separate actions with an own-client check.
  This plan does not touch them.

## 3. Files, compatibility and UI risk

| File | Change |
| --- | --- |
| `packages/reporting/src/lib/reports/clientScope/reportClientScope.ts` | multi-resource scope |
| `packages/reporting/src/lib/reports/clientScope/narrowedTenantDb.ts` | pass the option through |
| `packages/reporting/src/actions/report-actions/reportingActionErrors.ts` | same, for `clientOutOfScopeError` |
| `packages/reporting/src/catalog/reportCatalog.ts` | `reportScopeResources`; refresh the profitability comment |
| `packages/reporting/src/catalog/assertReportAccess.ts` | use it |
| `packages/reporting/src/catalog/resolveReportSubject.ts`, `reportAccess.ts` | hub hides what the server refuses |
| `packages/reporting/src/lib/schedulable/reportAccess.ts` | same scope for owners and recipients |
| `packages/reporting/src/catalog/*.test.ts`, `clientScope.test.ts` | unit coverage |
| `server/src/test/integration/billing/profitabilityReportAccess.integration.test.ts` | new suite, section 4 |

`profitabilityReportActions.ts` needs no change. No migration, permission or translation key is needed; the
existing refusal text applies.

**Risks**

- **Intended loss of access.** Staff with a `billing` client rule lose profitability and deferred revenue, in the
  hub and in schedules they own or receive. Release notes should say so.
- **Closed bundles.** A closed bundle that omits `billing` counts as narrowed to nothing. "Single-client
  technician" already says billing is denied, so this matches its description.
- **Other callers.** The default stays `['client']`, so helpdesk, SLA, survey, inventory and project reports are
  unchanged.
- **UI.** `ProfitabilityReport.tsx` already shows a refusal as a plain sentence, not an error banner. Check the
  Profitability tab inside Contract reports, where only that tab may be refused.
- **Cost.** Tenants with no published bundle still pay one cached probe.

**Rejected: narrowing the fact SQL now.** The eight loaders are raw CTEs with different client paths (invoice,
time-entry work item, material, sales order, project), and allocation divides shared charges across tickets. A
missed predicate would produce a plausible wrong total. The finding accepts refusal as the alternative.

## 4. Regression tests

New suite `profitabilityReportAccess.integration.test.ts`, modeled on `arAgingReport.integration.test.ts`: real
Postgres, real `assertReportAccess`, real `hasPermission` over seeded roles, real published bundles. Stub only
session, product and tier. The existing arithmetic suite keeps its stub.

Seed two clients with different invoice revenue, plus ticket labor and a cost rate, so all four actions have
something to leak. Run every case against all four actions.

| Case | Expected | Before the fix |
| --- | --- | --- |
| Staff, `billing:read` rule = A | refused, `raw_sql` key | **fails on main** |
| Staff, Finance Reviewer rules, portfolio = A | refused | **fails on main** |
| Staff, closed bundle omitting `billing` but naming `client` with no client limit | refused | to confirm |
| Portal Admin and Finance with `billing:read` | refused, `internalOnly` | passes; fails without the gate |
| Staff, `client:read` rule = A | refused, `raw_sql` key | passes; fails without the gate |
| Same, passing `clientId` = A, then B | refused both times | passes; fails without the gate |
| Staff without `billing:read` | refused | control |
| Unrestricted MSP Admin and Finance | both clients, exact totals | control |
| Unrestricted staff in a tenant where others are restricted | both clients, exact totals | control |

For each refusal, also assert that the payload contains neither client's name nor any amount.

**Proving the tests bite.** The first two rows must fail on unmodified main. For the portal and `client` rows,
run once with the gate call removed and record the failures as evidence; that edit is never committed.

Unit tests: AND semantics when the two resources allow different clients, `reportScopeResources` for every catalog
entry, hub list and server refusal agreeing for a billing-restricted viewer, and scheduled delivery refusing one.

## 5. For Human Review

**Decisions**

1. **Should a `billing` client rule restrict billing reports?** Recommended: yes. Today it governs quotes, and the
   starter bundle describes "billing records". If no, this card becomes tests only.
2. **Refuse or narrow profitability for restricted staff?** Recommended: refuse now; rebuild the SQL only if
   customers ask for it.

**Not established**

- Whether any customer uses a `billing` client rule, and so how many people lose access.
- The deployed version in each hosted environment. This plan verifies `main` only.
