# PRD - Restrict contract-line, rate and billing-configuration actions and REST routes to authorized MSP principals

- Slug: `2026-11-12-security-billing-contract-line-and-config-guards`
- Date: `2026-11-12`
- Status: Draft
- Source: 13 security follow-up cards, 17 findings (see "Source cards"); verbatim copies in `source-findings.md`
- Standards: `docs/AI_coding_standards.md`; reuse existing shared guards and helpers rather than adding near-duplicates.

## Summary

One consolidated security project for a single failure family: contract-line, rate, cost-rate, billing-cycle, report and document-template operations that are MSP-side capabilities but are guarded only by a bare `billing:*` permission check (server actions) or by API-key authentication alone (REST). Two audiences can reach them that must not:

1. Client-portal users. The permission catalog deliberately grants client-scoped `billing:read` / `create` / `update` to client Admin and Finance roles (for portal billing screens), and `hasPermission` accepts that grant for a client principal. Actions that only call `hasPermission(user, 'billing', ...)` therefore authorize a portal user to read or rewrite tenant-wide MSP billing data.
2. API-key holders without billing rights. `ApiContractLineController` routes are wrapped only in `withApiKeyRouteAuth` (authentication, product gating, rate limiting). Most operations never check a billing permission, and the ones that do use plain `hasPermission(context.user)`, ignoring a service principal's own grants.

Each finding is a judgment with evidence, not proof. The implementer confirms each by reading the code on `main`, then either fixes it and adds a regression test that fails without the fix, or records concrete code evidence that it is not real. The findings were written against earlier merge commits; the code was re-read on main at `88c634d5b5` (see `SCRATCHPAD.md`): all 17 are still present. Anything that turns out already fixed is marked `verifyFirst` in `features.json` and must be closed with evidence, never dropped.

## Problem

Observed shapes:

- **Tenant-wide reads reachable by client users**: `getContractLines` (every contract line, id and custom rate), `getContractRevenueReport` (every customer's contract, monthly recurring revenue, YTD billed), `listCostRates` (every internal employee's identity, email and labor-cost history).
- **Rate and configuration writes reachable by client users**: `updateContractLine` (`custom_rate`), `updateContractLineService` (service-level rates), `createCustomContractLine` (adds billable lines to any contract id), `updateBillingCycle` (rewrites another customer's cadence and regenerates future service periods), `upsertCostRate`, `saveDocumentTemplate` (overwrite and activate MSP document templates, including payment instructions and branding).
- **Create-versus-update confusion**: `upsertPlanServiceConfiguration` requires only `billing:create` but silently takes the update path when a configuration exists, so a create-only user overwrites pricing.
- **REST contract-line API with no billing RBAC**: contract-line list/create/update/delete, service add/update/remove, activation, copy, bulk create/update/delete, bulk add/remove services, analytics, client-contract-line assignment, and `GET /contracts` (collection) are authentication-only. A restricted key can set `is_active: false` (suppressing future billing), rewrite rates, or bulk-delete lines.
- **Principal intersection ignored**: `ApiContractLineController.requireBillingPermission` checks only the impersonated human (`context.user`), so a low-privilege service principal acting as an administrator inherits the administrator's billing rights.

Impact: a portal user or an under-privileged key can disclose competitors' billing data, change prices that drive future invoices, suppress billing, or change when other customers are invoiced.

## Goals

1. Every contract-line, preset, line-service, service-configuration, cost-rate, billing-cycle, contract-report and document-template server action requires a tenant-matched MSP principal (internal or service) holding the MSP-audience permission, through one shared guard. Client-audience grants of the same name never satisfy it.
2. Line-level writes authorize the actual owning contract/template and line inside the write transaction (under lock), before any row is written, using one shared authorizer.
3. Create-versus-update classification for configuration upserts happens inside the transaction under the line lock, and requires `billing:update` when a row exists and `billing:create` when it does not, for every upsert action.
4. Every `ApiContractLineController` operation, including all legacy/alias methods and bulk routes, enforces the billing permission matching its HTTP effect (read/create/update/delete) through one declarative guard built on `hasApiContextPermission`, so a service principal and its act-as human must both hold the grant.
5. Document-template actions require an MSP principal plus an MSP-only permission (not a client-portal-grantable billing permission).
6. All 17 findings are closed by a behavioral regression test that fails without the fix, or by pinned evidence that the finding is not real.

## Non-goals

- Changing the permission catalog or default role grants, except where a decision below explicitly says otherwise (none planned).
- Redesigning the authorization kernel, record-level policies or API-key bundle narrowing (owned by `2026-11-12-security-api-key-principal-scope-propagation` and `2026-11-12-security-authz-kernel-and-workflow-fail-closed`).
- Building new client-portal billing screens. If a client-facing capability is wanted later it is a separate action bound to the authenticated contact's client; this plan only verifies nothing in the portal currently consumes the guarded actions.
- Invoice lifecycle and invoice permission findings (separate plan).
- Observability, metrics, audit logging, feature flags, rollout machinery.
- Asset, document and RMM handlers named in the principal-intersection finding are owned by sibling plans; this plan coordinates (see "Cross-plan coordination"), it does not duplicate them if already migrated.

## Users and Primary Flows

- MSP Admin and Finance users editing contract lines, rates, billing cycles, cost rates, reports and document templates in the billing dashboard: no change, must keep working.
- MSP users with partial billing roles (create-only, update-only, read-only): behavior must now match their grants exactly (create-only can no longer overwrite).
- API integrations using user-owned keys and service-principal keys with act-as: allowed exactly when the effective user and, if present, the principal hold the billing permission for the operation.
- Client-portal Admin/Finance users: must receive a permission error from every action listed here and no data.

## UX / UI Notes

No new UI. Denials use the existing action permission-error shape (`permissionError(...)` / `ContractScopeError` mapping already used by `contractActions.ts`) and, for REST, the existing 403 path (`ForbiddenError`). MSP screens call these actions already; client-portal screens do not (confirmed by grep on main, to be re-verified).

## Shared mechanism

The fix is one idea applied everywhere: **the permission check names the audience, not just the string.** There are three small shared pieces; most of the work is applying them, not inventing anything.

### M1. One MSP-principal guard for server actions
`packages/billing/src/lib/billing/contractAuthorization.ts` already exports `assertMspContractBillingPermission(user, tenant, action, context, trx?)`: rejects a missing user, a tenant mismatch, or any user that is not `isMspPrincipalUserType` (internal or service), then requires `hasPermission(user, 'billing', action, trx)`; `E2E_AUTH_BYPASS` skips only the permission lookup. `contractActions.ts` already uses it. Generalize it to take the resource (`billing` or `billing_settings`), keep the existing export as a wrapper, and add a small adapter so actions that return permission errors (rather than throw) can use it. All actions in this plan call it first. `isMspPrincipalUserType` comes from `@alga-psa/types` (already used elsewhere in billing and tickets); no new predicate.

### M2. Transactional owner authorizers
- `assertContractLineMutationAuthorized(trx, user, tenant, contractId, contractLineId)` already resolves a template or live contract under `FOR SHARE`, the line under `FOR UPDATE`, and requires the MSP guard; it needs both ids. Add a variant that resolves the owner from the line id alone (live or template line), for actions such as `updateContractLine`, `updateContractLineService` and the configuration actions that receive only a line id.
- `authorizeMembershipWrite` (in `contractLineMembership.ts`) already classifies create vs update under a line lock for `addServiceToContractLine` and the bucket overlay actions, but checks `hasPermission` only. It gains the MSP guard, and a sibling classifier for configuration-only upserts (existing configuration row means `billing:update`, absent means `billing:create`) is used by every upsert action, replacing the pre-transaction `billing:create` check in `upsertPlanServiceConfiguration`, hourly, bucket and user-type-rate upserts.

### M3. Declarative guard for the REST controller
`hasApiContextPermission` (`server/src/lib/api/middleware/apiContextPermission.ts`) already requires both the effective user and the via-principal to hold a permission. `ApiContractLineController` gets one wrapper (for example `guarded('update', handlerFactory)`) applied to every operation, mapping each HTTP effect to read/create/update/delete, running before body parsing/validation and before any service call. Legacy/alias methods delegate to the primary operations and inherit the guard. `requireBillingPermission` is rewritten on top of it (closing the principal-intersection finding). A contract test enumerates the controller's operations so an unmapped new operation fails CI.

The permission-to-operation map:

| Effect | Permission | Operations |
|---|---|---|
| Read | `billing:read` | list/get lines, get services, get fixed config, analytics, usage metrics, list/get contracts, assignments, client-contract-line lists |
| Create | `billing:create` | create line, add service, create template/from template, create contract, add contract line, create assignment, assign to client, copy, bulk create, bulk add services, upsert fixed config |
| Update | `billing:update` | update line/contract/assignment/service, activation, unassign, bulk update, bulk remove services |
| Delete | `billing:delete` | delete line/contract/assignment, remove service, bulk delete |

(Final mapping per operation is decided by reading each handler's actual effect; the table is the starting point and unassignment follows the source card: `billing:update`.)

## Per-area fix approach

### A. Contract-line authoring actions (F005-F008, F016, F026-F029, F030)
- `createCustomContractLine` (and `copyPresetToContractLine`): perform the MSP guard (`create`) as the first statement in the transaction, then validate and resolve the target contract, then insert line, attach to contract, and create service/rate configurations. Attachment goes through the same ownership boundary used by `addContractLine` in `contractActions.ts`.
- `updateContractLine`: call the line-id authorizer (`update`) before `updateContractLineInTransaction`; keep the existing system-managed-default check.
- `updateContractLineService`: authorize in the transaction before the template/live branch; today the permission check is outside the transaction and the owner is never resolved.
- `getContractLines`: MSP guard (`read`); no client-bound variant unless F034 finds a consumer.
- `upsertPlanServiceConfiguration` and sibling upserts: the shared classifier inside `knex.transaction`, after the line lock, replacing the pre-read.
- Remaining actions in `contractLineAction.ts`, preset actions, service-membership actions, configuration actions and sibling configuration files (F026-F030) get the same guard; each file's exports are listed in `features.json` and a contract test asserts coverage.

### B. Billing-cycle actions (F009, F024)
`updateBillingCycle` and the other billing-cycle actions use the MSP guard before any read of client billing settings. The cadence engine (`applyClientCadenceChange`) is unchanged. Any portal billing-schedule capability, if one is ever wanted, is a separate action keyed to the authenticated contact's client.

### C. Contract reports (F010, F023)
All five report actions use the MSP guard (`read`). Their queries are tenant-wide by design for MSP users.

### D. Cost rates (F011, F012, F022)
All four cost-rate actions use the MSP guard (`read` for list, `update` for upsert/delete/impact). These return employee identity and labor cost, so internal-only is the correct audience.

### E. REST contract-line controller (F013-F015, F017-F019, F021, F031, F032)
Apply M3 to every operation. Bulk operations guard before `readBulkBody` and outside per-item `try/catch` (`bulkRemoveServicesFromPlan` and `bulkAddServicesToPlan` currently convert any thrown error into a per-item result, which would otherwise turn a 403 into a 200 with error entries). Routes remain wrapped in `withApiKeyRouteAuth`; the controller owns authorization so all 28 route files inherit it.

### F. Document templates (F020, F025)
Guard every template action with the MSP guard against the existing MSP-only `billing_settings` resource (`read`/`update`/`delete`; catalog rows have `msp: true, client: false`, default grants Admin and Finance, plus Project Manager for read). No catalog migration is needed. Preview actions keep their additional `sales_order:read` checks.

## Cross-plan coordination

The principal-intersection card also names asset audit, asset custody, document attach and RMM sync handlers. Those belong to `2026-11-12-security-asset-groups-custody-and-audit-authz`, `2026-11-12-security-rmm-and-documentation-integration-authz` and `2026-11-12-security-api-key-principal-scope-propagation`. Feature F032 asks the implementer to check whether they already use the context-aware helper; if not, migrate them with the same helper rather than leaving them. The `apiContextPermission` helper this plan relies on is shared with those plans; do not fork it.

## Data / API / Integrations

No schema or migration. Reads existing `contract_lines`, `contract_template_lines`, `contracts`, `contract_templates`, `contract_line_services`, configuration tables, `client_billing_settings`, `document_templates`, `user_cost_rates`. REST request/response shapes are unchanged; only 403s are added.

## Security / Permissions

- Audience is decided by `isMspPrincipalUserType(user.user_type)` and tenant equality; permission strings alone are never sufficient.
- Authorization precedes any read of the target record's data, and in write paths precedes any insert/update inside the same transaction under the row lock.
- Not-found and not-permitted for ids in another tenant must not reveal existence.
- `E2E_AUTH_BYPASS` may only skip the permission lookup, never the principal/tenant check (matches current helper).
- REST: both the effective user and the principal must hold the permission (`hasApiContextPermission`). Record-level narrowing by API-key bundles is outside this plan.

## Risks / ordering / rollout

- Legitimate callers: MSP billing screens must keep working. Guards must be placed so an MSP user with the right permission is never refused (service principals count as MSP principals for server actions).
- Behavior change for partial roles: a create-only MSP user can no longer overwrite existing usage configuration through the upsert path; a user who relied on that now needs `billing:update`. This is the intended fix.
- Document templates move from `billing:*` to `billing_settings:*`. Default grants are identical (Admin, Finance), but tenants with custom roles that hold `billing:update` without `billing_settings:update` will lose template editing until granted. Call out in release notes; open question below on a dedicated `document_template` resource.
- Existing unit tests mock users as `{ user_id }` without `user_type`/`tenant`; fixtures must be updated to internal users (F033). Do not relax assertions.
- The bulk-removal and bulk-add loops swallow thrown errors; guards must sit outside them.
- Order of work: M1, M2, M3 first, then per-area application, then the contract tests (they catch misses in files not named by a finding).
- No migration; rollback is a code revert.

## Open Questions

- Document templates: use `billing_settings` (no migration, chosen here) or add a dedicated MSP-only `document_template` permission via a catalog migration? Source card allows either.
- Does any client-portal flow (now or planned) need a read-only view of its own contract lines or billing cycle? Grep found none; F034 re-verifies before the implementer closes it.
- Should the REST permission for activation and unassignment of lines be `update` (source card) or a distinct action? Plan follows the source card.

## Acceptance Criteria (Definition of Done)

1. Every finding in `features.json` (one per source finding, plus the infrastructure and family-sweep features) is either implemented with a regression test that fails without the fix, or closed with pinned code evidence that it is not real or already fixed on main.
2. A client-portal user holding client-scoped `billing:*` grants is refused by every action listed in the features (no data returned, no rows written), verified by DB-backed tests for the writes and action tests for the reads.
3. A create-only MSP user cannot change an existing service configuration through any upsert action; an update-only user cannot create one.
4. Every `ApiContractLineController` operation and alias returns 403 for a key whose effective user, or via-principal, lacks the mapped billing permission, and a contract test fails if an operation is added without a mapping; authorized callers keep working.
5. Document-template actions are unavailable to client users and to MSP users without the MSP-only permission.
6. Existing MSP billing tests pass with internal-user fixtures; no assertions weakened.
7. `SCRATCHPAD.md` records the verification result for each finding and any not-real findings with file:line evidence.

## Source cards

| Card id | Original title | Original PR |
|---|---|---|
| `32e5e8c3-5e2d-5fc9-b92e-791f01494753` | Security: authz in createCustomContractLine | #4181 |
| `d01cc4c8-343a-571e-806e-ef0ac45d04b5` | Security: authz in updateContractLineService | #4181 |
| `093ff06e-420c-55e7-ab97-f0a2c36e83ab` | Security: 2 findings in contractLineAction.ts | #4181 |
| `f8a5c452-9193-5dd9-9396-a1b4eec106ee` | Security: authz in updateBillingCycle | #4095 |
| `c1cef12b-44ae-51d5-8caf-713edf0dee58` | Security: authz in getContractRevenueReport | #4095 |
| `ac23ff52-69c7-5c36-be86-5275eb5ebb12` | Security: 2 findings in costRateActions.ts | #4095 |
| `374cb5b3-7f8a-533b-8956-cbb0590c906b` | Security: authz in updatePlanService | #4102 |
| `bc304885-7b30-5658-810c-898faee7a1bf` | Security: 2 findings in ApiContractLineController.ts | #4237 |
| `3e63617c-05ca-528e-947b-73b9aaf1370d` | Security: authz in upsertPlanServiceConfiguration | #4006 |
| `cb3f78cd-a3b3-56ae-92e0-31d39c815926` | Security: 2 findings in ApiContractLineController.ts | #3774 |
| `0b1ef23b-ac1f-570e-bc26-667fa0b673a5` | Security: authz in ApiContractLineController | #4137 |
| `48655113-fbf3-51fe-9db4-d55d7ff23e1a` | Security: authz in saveDocumentTemplate | #4197 |
| `f03373e5-240c-5afa-b3b0-a0bd26a4066e` | Security: authz in requireBillingPermission | #4075 |

Every finding is a judgment with evidence, not proof. For each, the implementer confirms by reading the code, then fixes it and adds a regression test that fails without the fix, or records concrete evidence that it is not real.
