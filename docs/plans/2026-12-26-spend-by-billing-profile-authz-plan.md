# Client scope in the spend-by-billing-profile report

Ticket alga-2026-0003773. Planned against `origin/main` 0e32eb5133. The change
builds on the shared report scope fix (alga-2026-0003777, PR #5032), so that pull
request merges first.

## What main does today

`billingProfileReportActions.ts` exports two actions,
`getSpendByBillingProfile` and `getChargesForBillingProfile`. Both already refuse
portal users, and refuse a client outside the viewer's `client` scope
(c9d9b2986f). Their queries read through the plain tenant handle, and no test
exercised the refusal against a real database.

## Change

- Start the charge and currency queries from `clientScopedTenantDb`, as a second
  layer behind the client check. Unrestricted users get the plain handle, so
  their queries do not change.
- Apply `billing` bundle rules as well as `client` rules in both layers. The
  report shows billing records, and a `billing` rule can be the only one that
  limits a user's clients. The catalog's `reportScopeResources` decides this.
- Add a real-Postgres regression test under
  `server/src/test/integration/authorization/`.
- Make `reportEnforcement.contract.test.ts` require the calls in both actions.

No migration, permission, API or text change.

## Test cases

Fixture: clients A and C, each with a finalized invoice and a charge in the
current and comparison periods. The report gate, bundles, portfolios and scope
resolution are real. The session, database handle, RBAC grant, product and plan
are stubbed.

| # | Case | Expected |
| --- | --- | --- |
| 1 | Restricted user, client A | Exact totals and charges |
| 2 | Restricted user, client C | Refused |
| 3 | Restricted user, client C with a comparison period | Refused |
| 4 | Restricted user, client A with C's profile id | No charges |
| 5 | Unrestricted user, client C | Exact totals and charges |
| 6 | Portal user, own and other client | Refused |
| 7 | Restricted user, empty portfolio | Refused |
| 8 | Restricted user, client C, client check stubbed out | No data |
| 9 | Billing-rule user, client C | Refused |
| 10 | Billing-rule user, client C, client check stubbed out | No data |
| 11 | Billing-rule user, client A | Exact totals and charges |

Cases 8, 9 and 10 are the ones that fail without the change.
