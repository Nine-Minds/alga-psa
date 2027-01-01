# PRD — Security: materials and catalog-cost authorization

- Slug: `2026-11-12-security-materials-and-catalog-cost-authorization`
- Date: `2026-11-12`
- Status: Draft
- Source: consolidation of six security follow-up cards (seven findings). Verbatim originals are in `source-findings.md` and must not be edited.

## Summary

Ticket materials, project materials, billing-module material wrappers, the catalog pickers and the generic `getServices` selectors are server actions guarded mostly by `withAuth` (authentication plus tenant) and a coarse RBAC check. They do not run record-level authorization, do not require an internal (MSP) principal, accept a caller-controlled `client_id`, and return internal acquisition cost and stock levels to any authenticated tenant user. This plan closes those gaps with two shared mechanisms instead of per-action patches:

1. A material authorization boundary: resolve the owning ticket or project, run the kernel decision for it, then perform the material operation in the same transaction. Client attribution is derived from the locked parent, never from the caller.
2. An authorized catalog projection: one catalog query with named projections (operational choice, picker, cost-bearing), each tied to a permission set, which omits (not nulls) cost, cost currency, reorder point and stock fields unless the caller is entitled to them.

## Problem

Every finding is a judgment with evidence, not proof. The implementer confirms each by reading the code on current main, then either fixes it and adds a regression test that fails without the fix, or records why it is not real (file:line facts). The findings were written against earlier merge commits and main has moved: Section "Status on main at planning time" records what was observed.

Findings by theme:

- Record-level authorization missing on material actions (tickets, projects, billing wrappers). Coarse `ticket:read/update` or `project:read/update` says a user may work with those records at all, not this record. Bundle narrowing and relationship rules can deny specific tickets/projects. A user who knows a hidden ticket/project UUID or a material ID could list financial material data, add charges and consume stock, edit billing routing, or delete a material and restore stock.
- Caller-controlled `client_id`. `addMaterial` prefers `input.client_id` over the parent's client and persists it on the material and the stock consumption; automatic billing selects unbilled ticket materials by `tm.client_id`. A user allowed to add material to one ticket could route the charge to another client's invoice. No DB constraint ties the material's client to the parent's client.
- Principal audience. The permission catalog grants client-portal `Admin` the `billing:create` permission. The billing-module material actions treat it as sufficient, so a portal Client Admin could create billable materials against another customer's ticket and consume MSP stock, including serialized units.
- Catalog cost and stock disclosure. Pickers and selectors ignore the user and return `sc.cost`, `sc.cost_currency`, reorder point, stock totals, or `sc.*` (default rate, cost) to any authenticated tenant user, including client principals and MSP users without service or inventory access. The repository's own companion action (`getServiceCatalogCostInfo`) documents cost as visible only to `service:update` holders, which establishes the violated policy.

## Goals

- Every ticket/project material action (list, add, update, delete, billing options) enforces record-level authorization for the owning record, in the same transaction as the operation, with material-ID commands resolving the owning record first.
- Every MSP material action requires an internal MSP principal with MSP-audience permissions. Portal principals cannot reach them.
- `client_id` for a material is derived only from the locked parent; a conflicting caller-supplied value is rejected; the public inputs no longer carry it.
- One shared authorized catalog query with explicit projections replaces the duplicate readers (projects picker, billing picker, projects/integrations/scheduling/billing `getServices`, inventory `queryCatalogPickerItems`). Cost, cost currency, reorder point and stock fields never reach a caller without the matching permission.
- Each finding is closed with a failing-without-the-fix regression test, or refuted with code evidence recorded in `SCRATCHPAD.md`.

## Non-goals

- Redesigning the permission catalog or granting new default permissions (a narrow operational-choice permission for technicians is an open question, see below).
- Building a client-portal material-creation feature. None is known to exist; if the implementer finds a live caller, expose a separate portal action as described under billing wrappers.
- Changing stock-consumption, serialized-unit or invoicing semantics beyond the client derivation.
- Observability, audit logging or performance hardening.
- Unrelated catalog admin actions (create/update/delete of services), which already check `service:*`.

## Users and Primary Flows

- MSP technician/dispatcher adding materials to a ticket they are allowed to see; PM adding project materials; Finance/Admin using billing-module material surfaces and quote/contract catalog pickers.
- Technician on a project task form choosing a service; scheduler/time-entry users choosing a service name.
- Client portal principals: must have no path to MSP material or catalog-cost actions.
- Legitimate flows must keep working: allowed users see the same pickers and lists; only cost/stock/pricing fields disappear for callers who were never entitled to them.

## Shared mechanism

### Material authorization boundary

Model: `authorizeTicketRecordAccess` (lives in `@alga-psa/authorization` so layers below tickets can use it). For each material command:

1. `withAuth` supplies user and tenant. Require `isMspPrincipalUserType(user.user_type)` and the coarse permission for the surface (ticket/project, or billing for billing wrappers).
2. Open one transaction. Resolve the owning record (ticket or project; for material-ID commands, tenant-scope the material lookup, read its `ticket_id`/`project_id`, and treat not-found as a no-op or not-found result that does not reveal whether a hidden record exists).
3. Run the kernel decision (`read` for list/billing-options, `update` for add/update/delete) on that record.
4. Perform the material operation on the same transaction (`listMaterials`, `addMaterial`, `updateProjectMaterialBilling`, `deleteMaterial` already accept a transaction/knex and join it via `withTransaction`).

Project authorization needs a façade equivalent to the ticket one. Today `packages/projects/src/lib/projectReadAuthorization.ts` supports a `read` check and imports a model from the projects package; inventory (the material service) sits below projects, so the façade moves to `@alga-psa/authorization` (as the ticket one did) with `read | update`, and the projects path re-exports it.

### Client attribution in `addMaterial`

`addMaterial` reads the parent row (with `FOR UPDATE`), takes `client_id` from it, and rejects a differing `input.client_id`. `client_id` is removed from the public action inputs and UI callers. The REST API path already omits it. The persisted client and the stock-consumption client are the parent's client.

### Authorized catalog projection

One catalog query used by all pickers/selectors, parameterized by projection:

- operational choice: service id, name, kind, billing method, unit; requires the minimum permission decided for the surface (`service:read`, or the narrow rule recorded in `SCRATCHPAD.md` for technician task/time-entry pickers).
- picker: adds SKU, category, description, default rate/currency rate, tax rate; stock fields only with `inventory:read`; MSP principal required for material pickers. The ticket picker needs `service:read` + `inventory:read`. The project picker and its price lookup need `service:read`; `inventory:read` adds stock quantities, reorder point and serialized-unit choices.
- cost-bearing: adds cost and cost currency; requires `service:update` (matching `getServiceCatalogCostInfo`). The rule "MSP principal with `service:update`" is defined once, in `@alga-psa/authorization/catalogCostAccess`.

Quote responses omit the cost keys under the same rule, and quote saves and create-from-template treat a cost hidden by it as hidden: stored costs are kept. It is applied at the response boundary, not added to the decision's redacted fields, so conversion and stored PDFs are unaffected.

Columns not allowed are omitted from the SELECT, so they are not in the response at all. Quote cost snapshots are resolved by the quote model from the catalog by service id, not taken from the browser.

## Per-area fix approach

### Ticket materials (tickets package)
On main the list/add/delete actions already authorize the ticket record in a transaction. Confirm, add regression tests (hidden ticket denied on list, add and delete by material ID), confirm the REST path and `listAvailableStockUnitsForMaterial` have equivalent gates, and fold the actions onto the shared boundary helper.

### Client attribution in `addMaterial`
See shared mechanism. Also cover project parents and the staging install path (which passes no client and so derives from the project).

### Billing material wrappers (portal principals)
`packages/billing/src/actions/materialActions.ts` has `list/add/delete` for ticket and project materials guarded only by `billing:*` (which client Admin holds), no principal check, no record authorization. Require MSP principal plus MSP billing permissions and route through the shared boundary. These wrappers duplicate the tickets/projects actions; if no live caller exists, deleting the duplicates is the cleaner fix (check the `actions/index.ts` re-export and component imports first). If a client-created-materials feature turns out to be live, expose a separate portal action that derives the client from the authenticated contact, verifies ticket visibility, rejects a client override and limits products/inventory operations.

### Project materials (projects package)
Add, list, billing options, update and delete all go through the project façade in one transaction. Update/delete by material ID resolve the actual project from the material row first. Check the staging install/undo actions that call `removeMaterialInTransaction` and `addMaterial` for the same gap.

### Catalog cost projection
Replace: projects `searchServiceCatalogForPicker` and `getServicePrices`, billing `searchServiceCatalogForPicker`, `getServices` in projects, integrations, scheduling and billing, and `queryCatalogPickerItems`, plus `listMaterials` cost columns, with calls to the shared projection. Consumers to check so legitimate flows do not break: project `TaskForm` (service picker, names only), integrations accounting-mapping modules (id/name), scheduling availability/time-entry pickers, billing contract/quote pickers and the quote markup display.

### QBO item import

The billing import can create catalog entries and update mapped entries in the same run. Execution requires the existing MSP accounting export permission plus catalog create and update permissions. The preview keeps the MSP accounting catalog permission and includes purchase cost and stored cost differences only for catalog editors.

## Ordering and risk notes

1. Land the shared pieces first (façade move, material boundary helper, catalog projection) with unit tests, then migrate callers one surface at a time.
2. Biggest regression risk is a legitimate role losing a picker: technicians on project task forms and time entry may lack `service:read`. Decide the operational-choice rule before changing `getServices` (open question) and verify the technician and default roles in the permission catalog (`server/migrations/utils/permissions/catalog.cjs`).
3. Removing `client_id` from action inputs touches the ticket and project material UIs; update types and callers together. No migration is required. A defensive DB constraint tying `ticket_materials.client_id` to the ticket's client is optional and, if added, must follow the Citus migration guidance (distributed tables; check for existing mismatched rows first).
4. Callers without `service:update` receive no cost. The project material add and edit forms keep the "Catalog unit cost" field and show "Not configured"; the quote markup indicator is not shown to them. Both must render cleanly when the field is absent.
5. Errors for hidden records should not reveal existence (same shape for missing and denied where the surrounding module already conceals).

## Project billing overview

`getProjectBillingOverview` keeps `billing:read` as its permission and also checks that the caller can read the project record. A hidden project is refused exactly like a missing one.

## Data / API / Integrations

No schema change required. REST: `ApiTicketController.addMaterial` already checks ticket access and `TicketService.addTicketMaterial` omits `client_id`; confirm it stays that way. Types: remove `client_id` from material action inputs; `IService` projections used by pickers get explicit narrower types.

## Security / Permissions

Principal: internal MSP user types only on material actions. Permissions: tickets (`ticket:read/update` + kernel), projects (`project:read/update` + kernel), billing wrappers (MSP `billing:*` + record authorization), catalog (`service:read`, `inventory:read`, `service:update` for cost). The coarse RBAC check stays; the kernel decision is additive.

## Observability

Out of scope (see Non-goals).

## Rollout / Migration

Code-only. No data migration. Behavioral change visible to users: pickers for callers lacking `service:update` no longer show cost; callers without `service:read` get empty pickers; the ticket material picker is also empty without `inventory:read`. A Project Manager with default grants can pick and add untracked and non-serialized products; serialized products need `inventory:read`.

## Open Questions

- Which minimum permission lets a project technician pick a task service and a time-entry user pick a service, if they lack `service:read`? Options: operational-choice projection gated by a narrower existing permission, or granting `service:read` to those default roles. Decide by reading the role defaults and the consumers; record in `SCRATCHPAD.md`.
- Is any client-portal material-creation flow live? (Expected: no.)
- Should a DB-level guard tying material client to parent client be added in addition to the code derivation?

## Acceptance Criteria (Definition of Done)

- Each of the seven source findings (features F001 to F007) is either fixed with a regression test that fails without the fix, or refuted with file:line evidence recorded in `SCRATCHPAD.md`. Features marked `verifyFirst` are re-confirmed against current code before any change and closed with evidence if already fixed.
- Every additional feature (F008 to F020) is done or refuted the same way.
- A bundle-restricted MSP user cannot list, add, update or delete materials (by parent or by material ID) on a hidden ticket or project; the denial leaves no row or stock change.
- A caller cannot attribute a material to a client other than its parent's, through any action, wrapper or internal caller.
- A client-portal principal, including Client Admin, cannot invoke any MSP material or catalog-cost action.
- No picker or selector response contains cost, cost currency, reorder point, stock totals or default rate for a caller lacking the matching permission; the key is absent from the payload.
- DB-backed integration tests run against the migrated schema for the authorization, attribution and projection behaviors; source-string contract tests are supplementary only.
- Standards followed: `docs/AI_coding_standards.md`; reuse shared helpers and standard components; no hardcoded currency.

## Source cards

| Card id | Original title | Original PR |
|---|---|---|
| `dca6a08a-c7d1-52a0-a583-edd64f6cee76` | Security: authz in listTicketMaterials | #4029 |
| `a59e20af-0260-5d49-959e-e8e04f23061a` | Security: authz in addMaterial | #4007 |
| `2055bd85-cc58-580e-b3ec-7238d5797470` | Security: authz in addTicketMaterial | #4095 |
| `7ae60af7-80db-5e3e-b2e4-d9da264dcd8c` | Security: 2 findings in materialCatalogActions.ts | #4184 |
| `1f73536c-23a0-5b00-8849-4e17f59973c5` | Security: authz in searchServiceCatalogForPicker | #4232 |
| `24604260-1a09-56d8-9cc3-a53d52075223` | Security: authz in getServices | #4306 |

## Status on main at planning time

See `SCRATCHPAD.md` for the per-finding table (still present / moved / apparently already fixed).
