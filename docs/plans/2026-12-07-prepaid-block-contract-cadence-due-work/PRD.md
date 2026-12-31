# Prepaid block due work on contract cadence

Plan for PR #4664 (`fix/prepaid-block-contract-cadence`).

**Status:** implemented on the PR branch.

**Base plan:** [`docs/plans/2026-10-13-prepaid-block-invoicing-plan.md`](../2026-10-13-prepaid-block-invoicing-plan.md), maintainer-authored. This plan does not edit it. It refines the **Listing → Window** bullet of that plan's due-work section for prepaid block issuances only. Where the two differ on the window or readiness of a block issuance, this plan describes the shipped behavior.

## Problem

Newly created consumption-mode prepaid blocks disappear from Generate Invoices when the line uses Contract anniversary cadence. The bug reproduces on unchanged main (`1ae35e357a`).

A prepaid block is an independent advance charge. The listing nevertheless grouped it under the contract's Hourly arrears invoice window. For a new monthly or annual block, that window starts next month or next year. The default "through today" filter then excludes it.

## Decisions

These two rules replace, for prepaid block issuances, the base plan's statement that "contract-cadence assignments use the contract cadence window".

- **Window.**
  - Client cadence uses a persisted client-cadence invoice window containing `due_date`. When no period is materialized, the window is derived from the client's billing schedule.
  - Contract cadence uses the **issuing line's service period** containing `due_date` as the block's advance window. It does not use the Hourly stream's later arrears invoice window, and it does not use another line's schedule.
  - An already-invoiced hourly period does not prevent listing a new block issuance.
  - When contract service-period coverage is missing, the listing logs an error that includes the line and the due date, so the coverage can be repaired.
- **Readiness.**
  - Only `due_date <= tenant business date` makes a block generatable.
  - The invoice window groups the charge. It must not defer a block that is otherwise due.
  - Blocks do not claim a `billing_cycle_id`.
  - Hourly time and overage keep their unchanged arrears periods.

## Scope and hourly safety

Only prepaid issuance listing changes. The following are unchanged:

- ordinary hourly timing
- recurring period materialization
- overage computation
- client-schedule behavior
- selectors
- invoice cycle settlement

Hourly streams remain in arrears.

## Change map

| Path | Change |
| --- | --- |
| `packages/billing/src/lib/prepaidBlockDueWork.ts` | `fetchPrepaidBlockIssuanceDueWorkRows` looks up the contract-cadence window by `rsp.obligation_id = issuance.contract_line_id` and by the service period that contains `due_date`. It no longer uses the earliest uninvoiced contract-wide invoice window. A missing period throws. The per-issuance catch logs that error and skips the row. |
| `server/src/test/unit/billing/prepaidBlockDueWork.test.ts` | Unit coverage for the rules above, using `materializeContractCadenceServicePeriods` fixtures. |
| `packages/billing/tests/prepaidBlockDueWork.db.test.ts` | Gated monthly and annual database regressions: issuance sync, period sync, listing and pricing. |
| `server/src/test/unit/docs/servicePeriodFirstBillingPlan.contract.test.ts` | Registers the new unit test in the service-period inventory. |

## Related work

PR #4688 ("Contract line schedule") carries this fix unchanged and adds line-anchored contract cadence on top of it.
