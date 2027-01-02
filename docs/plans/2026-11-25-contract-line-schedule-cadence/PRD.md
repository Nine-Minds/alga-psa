# Contract line schedule cadence

Plan for PR #4688 (`feature/contract-line-cadence-schedule`). It replaces #4531.

**Status:** implemented on the PR branch.

**Depends on:** PR #4664, whose plan is `docs/plans/2026-12-07-prepaid-block-contract-cadence-due-work/`. This branch carries #4664's commits, and #4664 should merge first.

**Base plan:** [`docs/plans/2026-10-13-prepaid-block-invoicing-plan.md`](../2026-10-13-prepaid-block-invoicing-plan.md), maintainer-authored. This plan does not edit it.

## Problem

An annual renewal line needs its own renewal date. Today every contract-owned line follows the contract assignment anniversary.

Contract line creation also omitted any line-anchored option.

## Decisions

1. Add **Contract line schedule** as a third cadence choice. It is stored as `cadence_owner = 'contract'` with `cadence_anchor = 'line'`.
2. Add `contract_lines.cadence_anchor`:
   - The type is `text`, `NOT NULL`, with default `'assignment'`.
   - A `CHECK (cadence_anchor IN ('assignment', 'line'))` constraint is added `NOT VALID` and validated in a separate non-transactional migration, so the add does not scan the table under an exclusive lock.
   - `'assignment'` keeps today's Contract anniversary behavior.
   - The anchor is only meaningful when `cadence_owner = 'contract'`.
3. The line anchor is the later of the assignment start and the authored line start. A missing line start inherits the assignment start.
4. One resolver, `resolveContractCadenceAnchorStart`, feeds every consumer, so they all derive the same period boundaries:
   - billing
   - service-period materialization
   - repair and audit paths
   - seat revisions
5. Validate anchors strictly:
   - A null or legacy anchor means `'assignment'`.
   - Any other unknown value throws. It never silently bills on the contract anniversary.
   - A change to the anchor counts as a change to the period shape, so periods are regenerated.
6. Creation persists the selected anchor before the service-period sync. Switching back to Client schedule or Contract anniversary stores `'assignment'`.
7. Templates and presets have no `cadence_anchor` column, so the choice is hidden for templates.
8. Prepaid blocks on a line-anchored line use that line's materialized, line-anchored service period. They do not use the contract assignment anniversary. This applies the #4664 window rule unchanged.

## Change map

| Path | Change |
| --- | --- |
| `server/migrations/20270101140000_add_cadence_anchor_to_contract_lines.cjs` | Adds the column and the `NOT VALID` check. |
| `server/migrations/20270101140100_validate_contract_lines_cadence_anchor_check.cjs` | Validates the check, outside a transaction (Citus). |
| `packages/types/src/interfaces/recurringTiming.interfaces.ts`, `billing.interfaces.ts` | Add `CADENCE_ANCHORS` and `CadenceAnchor`, and `IContractLine.cadence_anchor`. |
| `packages/billing/src/lib/billing/contractLineWindow.ts` | Adds `normalizeCadenceAnchor` and `resolveContractCadenceAnchorStart`. `resolveContractLineBillingWindow` uses them. |
| `packages/billing/src/lib/billing/billingEngine.ts`, `seatRevisions.ts` | Anchor contract-owned periods through the resolver. |
| `packages/billing/src/actions/contractCadenceServicePeriodMaterialization.ts`, `recurringServicePeriodActions.ts` | Materialize and regenerate periods on the resolved anchor. |
| `packages/billing/src/actions/arrearsOnlyLineRepair.ts`, `contractCadenceCoverageAudit.ts` | Repair and audit use the same anchor. |
| `packages/billing/src/actions/contractLineSaveAction.ts` | Saves and validates the anchor. An anchor change rematerializes periods. |
| `packages/billing/src/actions/contractLinePresetActions.ts` | Custom-line creation persists the anchor before the period sync. |
| `packages/billing/src/components/billing-dashboard/contracts/ContractLines.tsx`, `CreateCustomContractLineDialog.tsx` | Three-choice cadence selector for edit and create. The invoice hint previews from the line start. |
| `server/public/locales/*/msp/contracts.json` | Adds `billing.cadenceOwner.contractLine` ("Contract line schedule"). |

## Not changed

- The default assignment-anchored behavior.
- Hypothetical enterprise simulator anchoring.
- The contract-template schema.
- Global hourly timing and client-schedule behavior.
