# PRD — Restrict tax configuration and client billing helper actions to MSP principals and the target client

- Slug: `2026-11-12-security-billing-tax-and-helper-scope`
- Date: `2026-11-12`
- Status: Draft

## Summary

Eleven security findings, from six follow-up cards, share one failure shape: a server action that mutates billing or tax state is reachable by a principal who should not reach it. Either it checks only a client-grantable permission (`billing:update` / `billing:read` are granted to client-portal Admin/Finance roles), or it checks nothing at all (the clients-package `*Async` wrappers discard the authenticated user), or it trusts a caller-supplied identifier without verifying that it belongs to the target client. The result is that a client-portal administrator, or an internal user who can merely read a client, can change tenant-wide tax rates and tax-source delegation, mark clients tax-exempt, rewrite billing cadence, create billing cycles, change invoice templates, edit another client's usage records, or make one client's billable time inherit another client's tax identity.

**One PR, ordered commits.** The deliverable is a single PR: "MSP-principal/permission guard plus target-client ownership on tax and billing helper actions". Nine of the eleven findings (the usage dashboard action, the six client billing helper wrappers, `updateTaxRate` and `updateTenantTaxSettings`) are the same failure, a billing or tax mutation reachable by the wrong principal or target client, and are fixed by the single mechanism below. The other two findings use a different mechanism and ride in the same PR as ordered commits: billing-profile ownership (shared write validators plus a composite FK migration, the `loadChargeComputeTaxContext` finding) and the contract-line membership race (a parent-line `FOR UPDATE` lock, the `authorizeMembershipWrite` finding). They share one PR because they touch the same files and call sites and need coordinated sequencing: the membership lock and the principal assertion both live in `contractLineMembership.ts` / `contractAuthorization.ts` (the lock primitive wraps `authorizeMembershipWrite`, which also gains the shared assertion), and profile ownership shares the `loadChargeComputeTaxContext` and ticket/project write paths with target-client scope checks. Commit order within the PR: (1) shared assertion and permission catalog, (2) action guards and wrapper removal, (3) profile ownership and composite-FK migration, (4) membership lock. Each commit is independently reviewable and leaves the tree green.

This plan applies one mechanism everywhere: **MSP principal + a permission the principal actually holds + target-client scope, enforced inside the mutation, in the transaction that writes**. It also removes the duplicated, unguarded mutation entry points so the guarded implementation is the only one.

## Problem

Source findings, grouped into five areas that together cover all eleven findings (each is a judgment with evidence, not proof; see "Source cards"). Area 2 is six findings (one per helper wrapper), so the areas map to findings as: area 1 = 1 finding, area 2 = 6, area 3 = 2 (`updateTaxRate`, `updateTenantTaxSettings`), area 4 = 1, area 5 = 1.

1. Usage dashboard: `updateUsageRecord` checks only `billing:update`, loads any tenant `usage_id`, and writes caller-supplied client/service/quantity/date/attribution without client ownership validation. `getUsageRecords` returns the whole tenant's usage rows to a `billing:read` holder, supplying the IDs. The billing engine consumes matching uninvoiced usage rows, so a client Admin can inflate another client's charges or drain its bucket entitlement.
2. Client billing helper wrappers (six findings) in `packages/clients/src/lib/billingHelpers.ts` (`updateClientTaxSettingsAsync`, `updateClientTaxExemptStatusAsync`, `addTaxRateAsync`, `updateClientBillingScheduleAsync`, `createNextBillingCycleAsync`, `setClientTemplateAsync`) take `_user` and perform no permission or scope check before calling shared writers. The client details screens render the corresponding forms without a billing permission gate, so any internal user who can read a client can mutate billing configuration. Canonical, authorized actions already exist in `packages/billing` for each one.
3. Tenant tax configuration (two findings): `updateTaxRate` and `updateTenantTaxSettings` rely on `billing:update`, which client Admin roles hold by default. The product-access guard only verifies the tenant is a PSA tenant; it does not restrict principal type.
4. Billing-profile ownership: `updateTicketWithCache` -> `updateTicketInTransaction` writes `billing_profile_id` without verifying the profile belongs to the ticket's client (the primary `updateTicket` path does verify). `loadChargeComputeTaxContext` then loads `client_billing_profiles` by profile id only and applies the foreign profile's `is_tax_exempt`. The database FK checks only `(tenant, billing_profile_id)`.
5. Contract-line membership concurrency: `authorizeMembershipWrite` locks the parent line and grants `billing:update` when membership and configuration both exist, but the removal path does not take that lock. Concurrent add and remove by a `billing:update` + `billing:delete` user (no `billing:create`) can re-create a removed template membership with attacker-controlled values.

## Goals

- Every mutation named above denies client-portal principals and any internal principal lacking the exact permission, and verifies the target client in the writing transaction.
- Tenant-wide tax configuration (rates, regions, components, thresholds, holidays, tax-source defaults, delegation) is writable only by MSP principals holding a dedicated MSP-only tax-configuration permission.
- Per-client tax mutations (`updateClientTaxSettings`, `createDefaultTaxSettings`, `updateClientTaxExemptStatus` and their clients-package `*Async` helpers) are not tenant-wide tax configuration: they require an MSP principal, the entity permission the canonical action already uses (`billing:update`, `client:update` for exemption) and target-client verification, with no additional dedicated-permission requirement.
- One guarded implementation per client billing/tax mutation; no clients-package wrapper reaches a shared writer unguarded.
- Billing-profile ownership is an invariant at persistence (shared validator on every write path + composite FK) and at consumption (billing engine constrains by client).
- All membership mutations (server action add, remove, bulk apply, REST) serialize on one parent-line lock.
- Each finding closes with a regression test that fails without the fix, or a recorded refutation with code evidence.

## Non-goals

- Redesigning the permission model, roles UI, or introducing client-portal self-service billing editing. If client-originated usage editing turns out to be intentional, that is raised as an open question; the default is MSP-only.
- Changing read semantics of billing-read surfaces beyond what the findings require (usage listing is in scope because it supplies IDs; tax-rate listing is not changed unless the implementer shows a need).
- Production-readiness extras (metrics, audit-log expansion) beyond preserving the audit logging the canonical exemption action already performs.

## Users and Primary Flows

- MSP Admin / Finance users: continue to manage tax rates, tax settings, billing schedule, cycles, invoice template and usage from the MSP billing and client screens. No behavioral change for holders of the proper permissions.
- Internal users with only `client:read` or similar: can still view client billing/tax screens where they could before, but write actions are denied with a clear permission message and controls are hidden or disabled.
- Client-portal Admin / Finance users: no access to MSP billing mutations; client-facing flows are unaffected.

## UX / UI Notes

The security boundary is the server action. The clients screens (`ClientDetails` tax settings tab, `TaxSettingsForm`, `ClientTaxRates` create control, `TaxRateCreateForm`, `ClientBillingSchedule`, `BillingConfiguration`) should gate controls on the same permission and render the action's permission error instead of failing silently. Use existing standard UI components and existing translation keys for permission errors (`msp/billing:errors.permissions.*` style); do not add custom UI.

## Requirements

### Shared mechanism

- A single assertion primitive: principal is MSP (`isMspPrincipalUserType`), user tenant equals context tenant, user holds `resource:action` (checked with the transaction where one is open). Existing near-duplicates to unify rather than copy: `assertMspContractBillingPermission` (`packages/billing/src/lib/billing/contractAuthorization.ts`) and `assertMspPermission` (`packages/clients/src/lib/authHelpers.ts`). `packages/clients` does not depend on `@alga-psa/billing`, so the primitive must live in a package both can import (`@alga-psa/auth/rbac` or `shared`), and any logic both packages need (for example the next-cycle eligibility decision `canCreateNextBillingCycle`) belongs in `shared/billingClients`.
- Dedicated MSP-only tax-configuration permission(s) in the permission catalog (`server/migrations/utils/permissions/catalog.cjs`, `client: false`), default-granted so current MSP Admin and Finance capability is preserved, with synchronization to existing tenants per `server/migrations/utils/permissions/README.md`.
- Target-client authorization ("action-aware access to the target client") means: the target `client_id` exists in the tenant, the principal's access to it is checked for the action being performed, and for a client principal (if ever allowed) `user.clientId` equals the target.

### Per-area fix approach

#### Client billing helper wrappers

For each of the six helpers: apply the shared assertion with the permission the canonical action uses (`billing:update` for tax settings, schedule, template; `client:update` for exemption; `billing:create` for next cycle), plus MSP principal and target-client check. Per-client rule (one rule for `updateClientTaxSettings[Async]`, `createDefaultTaxSettings` and `updateClientTaxExemptStatus[Async]`, canonical and helper alike): MSP principal + that entity permission + target client in the tenant; the dedicated tax-configuration permission is not required because these mutate one client's own settings, not tenant-wide tax configuration. `addTaxRateAsync` is different because it creates a tenant-wide tax rate: it delegates to, or enforces exactly the same MSP principal + dedicated tax-configuration permission and rate validation as, the canonical `addTaxRate` (the `billing:create` check is replaced, not kept). Preferred end state: the UI calls one guarded implementation; the duplicate wrapper is deleted or reduced to a delegate. `createNextBillingCycle[Async]` requires MSP principal + `billing:create` + target-client authorization and must also run the `canCreateNextBillingCycle` eligibility decision; a client-portal Admin holding `billing:create` is denied. The exemption mutation keeps its audit logging in the single implementation.

#### Tax configuration actions

`updateTaxRate`, `addTaxRate`, `deleteTaxRate`, `updateTenantTaxSettings`, and the other tax-configuration mutations in `taxSettingsActions.ts` require MSP principal + the dedicated tax-configuration permission. This covers tenant-wide configuration only: tax rates, tax regions, components, thresholds, holidays, `updateDefaultTaxRateSetting`, `applyCatalogTaxRateBackfill`, `dismissTaxDelegationNudge` and `updateTenantTaxSettings`. The per-client mutations (`updateClientTaxSettings`, `createDefaultTaxSettings`, `updateClientTaxExemptStatus`) follow the per-client rule above (MSP principal + `billing:update`/`client:update` + target client) in both the canonical `taxSettingsActions` versions and the clients-package helpers, and are denied for client-portal principals and for internal users lacking the entity permission. Reads keep their current gate.

#### Usage dashboard actions

Require MSP principal on `createUsageRecord`, `updateUsageRecord`, `deleteUsageRecord`, `getUsageRecords`, `getEligibleContractLinesForUI`, `getClients`. On create and update, validate the (client, service, contract line) triple is consistent and the usage row's existing and resulting client are within scope before reversing and reapplying bucket consumption. If the product intends client-originated usage, enforce `user.clientId` for both the stored and resulting record instead (open question).

#### Billing-profile ownership

One shared validator (extend `TicketModel.resolveTicketBillingProfileId`, which already rejects cross-client and archived profiles on create) used by every ticket write path (`updateTicket`, `updateTicketInTransaction`/`updateTicketWithCache`, `TicketModel.updateTicket`, REST `TicketService`) and project writes; it also revalidates or clears the profile when `client_id` changes. Add a composite FK on `(tenant, client_id, billing_profile_id)`, which needs a unique key on `client_billing_profiles(tenant, client_id, billing_profile_id)`; pre-flight and remediate existing cross-client rows first and follow `citus-migration-gotchas`. In `loadChargeComputeTaxContext`, constrain `profileRows` by `client_id`, exclude unowned IDs from tax-setting provisioning, and reject a resolved work-item profile that is absent from the client's validated set rather than applying its tax identity.

#### Contract-line membership concurrency

Introduce one transaction primitive that takes the parent-line `FOR UPDATE` lock (live line, else template line) before any child-row read or write, and have add (`authorizeMembershipWrite`), removal (`removeServiceFromContractLineInTransaction`), the bulk apply path (removals currently run before any lock), and the REST `ContractLineService` add/remove/update paths all go through it.

### Non-functional Requirements

- No new tenant-scoping regressions: all queries stay tenant-scoped (`tenantDb`/`tenantScopedTable`).
- Permission errors reuse existing error shapes and i18n keys.

## Data / API / Integrations

- Migration: permission catalog entries (data sync) and the composite FK + supporting unique key (schema). Both must be idempotent and Citus-safe (`client_billing_profiles` is tenant-distributed; see the precedent in `20260816010000_add_billing_profile_assignment_columns.cjs`).
- No public REST contract change, except that REST ticket and contract-line-service paths gain the same validation.

## Security / Permissions

This is the substance of the plan. Default catalog grants: client-portal roles receive none of the tax-configuration permissions. Existing MSP Admin/Finance keep effective access. Test bypass flags never bypass principal or tenant isolation (mirror `assertMspContractBillingPermission`).

## Observability

Out of scope.

## Rollout / Migration

Ordering and risk:

1. Commit 1 of the PR: land the shared assertion and permission catalog entries first (additive, no behavior change until actions call them). Ensure existing tenants are synchronized before the actions require the new permission, otherwise MSP Admin/Finance would be locked out of tax configuration.
2. Commit 2: guard the actions and remove duplicate wrappers. Risk: legitimate callers that route through the wrappers with a user lacking the permission (custom roles that held `billing:update` but not the new tax permission). Document in release notes; default grants cover Admin/Finance. The per-client tax mutations keep their existing entity permissions, so roles that hold `billing:update`/`client:update` are unaffected apart from the new MSP-principal and target-client checks.
3. Commit 3: profile ownership. Data-fix existing cross-client ticket/project profile references (report first, then clear or reassign) before adding the composite FK, otherwise the migration fails. The billing engine change ships with or before the FK, so already-bad rows are rejected explicitly (never silently skipped, and a foreign profile's tax identity is never applied) in the window before the FK exists; the data-fix and report step clears all such rows before the FK is added. If a legacy bad row is hit before it is cleared, `loadChargeComputeTaxContext` fails that charge computation with an explicit error, so the affected invoice run fails or flags that charge rather than producing a charge with a foreign or silently dropped tax identity; the report from the data-fix step identifies these rows so they can be corrected and the run retried.
4. Commit 4: membership lock. Lock-ordering risk. Always lock the line row first; do not take it after child rows in any path.

## Open Questions

- Is client-originated usage editing intentional anywhere (client portal)? Default: no, MSP-only.
- Dedicated permission naming and granularity (single `tax_settings:update` vs. per-action create/update/delete). Default: per-action to mirror catalog conventions, granted to MSP Admin and Finance.
- Whether existing MSP custom roles should be auto-granted the new permission on sync.

## Acceptance Criteria (Definition of Done)

- Every feature in `features.json` is either fixed with a regression test in `tests.json` that fails without the fix, or closed with a recorded refutation (file:line evidence) in `SCRATCHPAD.md`; features marked `verifyFirst` are re-confirmed against main first.
- A client-portal Admin and an internal `client:read`-only user cannot perform any mutation listed above; an MSP user with the proper permission still can.
- `loadChargeComputeTaxContext` never applies a profile the effective client does not own; the database rejects such references.
- Concurrent add/remove on template and live lines cannot recreate removed membership.
- The Prepare Human Review guide demonstrates the resolution of each of the 11 findings individually (usage dashboard `updateUsageRecord`; the six billingHelpers.ts wrappers `updateClientTaxSettingsAsync`, `updateClientTaxExemptStatusAsync`, `addTaxRateAsync`, `updateClientBillingScheduleAsync`, `createNextBillingCycleAsync`, `setClientTemplateAsync`; `updateTaxRate`; `updateTenantTaxSettings`; `loadChargeComputeTaxContext`; `authorizeMembershipWrite`), not as a single aggregate walkthrough, for each of the six source cards.
- Standards followed: `docs/AI_coding_standards.md`; existing shared components and helpers are reused, with no new near-duplicate permission helpers.

## Source cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| `af48a1b5-af08-5b19-8531-9fd575de2ef7` | Security: tenant-scoping in updateUsageRecord | https://github.com/Nine-Minds/alga-psa/pull/4181 |
| `edba2ebe-3150-575f-9aec-ae67904a9b84` | Security: authz in authorizeMembershipWrite | https://github.com/Nine-Minds/alga-psa/pull/4006 |
| `723866ba-93b3-5636-b94e-330b50ab3fd4` | Security: 6 findings in billingHelpers.ts | https://github.com/Nine-Minds/alga-psa/pull/4230 |
| `832e119d-d833-599d-8eb7-63887dcc7931` | Security: tenant-scoping in loadChargeComputeTaxContext | https://github.com/Nine-Minds/alga-psa/pull/3853 |
| `843b6377-c382-5f85-9804-046cc4023cf0` | Security: authz in updateTaxRate | https://github.com/Nine-Minds/alga-psa/pull/3787 |
| `26a05fc9-a694-5bd5-9c0a-bc529aa7d8a3` | Security: authz in updateTenantTaxSettings | https://github.com/Nine-Minds/alga-psa/pull/3787 |

Verbatim source text: `source-findings.md` in this folder (do not edit). Every finding is a judgment with evidence, not proof: the implementer confirms by reading the code, fixes it and adds a regression test that fails without the fix, or records why it is not real.
