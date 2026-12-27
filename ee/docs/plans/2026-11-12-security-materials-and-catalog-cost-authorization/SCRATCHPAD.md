# Scratchpad — Security: materials and catalog-cost authorization

- Plan slug: `2026-11-12-security-materials-and-catalog-cost-authorization`
- Created: `2026-11-12`
- Planning baseline: main at `88c634d5b5`; findings were written against earlier merge commits.

## What This Is

Working log for the implementer. Source cards are verbatim in `source-findings.md`. Append decisions and evidence as each feature is confirmed, fixed or refuted.

## Per-finding status on main (read-only code review at planning time)

| Feature | Finding | Status on main | Evidence |
|---|---|---|---|
| F001 | tickets `listTicketMaterials` (+add/delete) lack record authz | Apparently already fixed (verifyFirst) | `packages/tickets/src/actions/materialCatalogActions.ts:115-140` list, `:146-182` add, `:189-231` delete all require an MSP principal, coarse permission, then `authorizeTicketRecordAccess` inside `withTransaction`; delete resolves the ticket from the material ID first. Still add regression tests. `listAvailableStockUnitsForMaterial` (`:~186`) has inventory:read only, no MSP check. |
| F002 | `addMaterial` honors caller `client_id` | Still present | `packages/inventory/src/lib/materials.ts:210` `input.client_id ?? parent.client_id`; parent row read without `forUpdate` (`:201-205`); `client_id` still in tickets/billing/projects action inputs and sent by `TicketMaterialsCard.tsx:282`, `ProjectMaterialsDrawer.tsx:321`. REST `TicketService.addTicketMaterial` (`server/src/lib/api/services/TicketService.ts:1756`) does not pass it. |
| F003 | billing `addTicketMaterial` allows portal Client Admin | Still present | `packages/billing/src/actions/materialActions.ts:79-100` checks only `hasPermission(user,'billing','create')`; catalog grants client:Admin billing:create (`server/migrations/utils/permissions/catalog.cjs:97`). No MSP principal check, no record authz, no transaction. |
| F004 | projects `addProjectMaterial` lacks record authz | Still present | `packages/projects/src/actions/materialCatalogActions.ts:185-194` coarse `project:update` only; list `:146-156`, billing options `:91-120`, update `:209-229`, delete `:245-262` same. Existing helper `projectReadAuthorization.ts` supports `read` only (`assertProjectReadAllowed`). |
| F005 | projects picker leaks cost/stock | Still present | `materialCatalogActions.ts:123-135` ignores `_user`; `queryCatalogPickerItems` (`inventory/src/lib/materials.ts:590-669`) selects cost, cost_currency, reorder_point, stock totals. Reference fix: tickets picker `:88-103` (MSP principal + service:read + inventory:read). |
| F006 | billing picker leaks cost | Still present | `packages/billing/src/actions/serviceActions.ts:218-309` no permission check, selects `sc.cost`, `sc.cost_currency`. Companion `getServiceCatalogCostInfo` `:349-400` gates on `service:update`. |
| F007 | projects `getServices` returns `sc.*` | Still present | `packages/projects/src/actions/serviceCatalogActions.ts:23-42` ignores `_user`, `select('sc.*')`; consumer `TaskForm.tsx:13,460`. |
| F008 | integrations `getServices` | Still present | `packages/integrations/src/actions/serviceCatalogActions.ts:25-55` ignores `_user`, `sc.*`. |
| F009 | scheduling `getServices` | Still present | `packages/scheduling/src/actions/serviceCatalogActions.ts:15-35` ignores `_user`, `sc.*`. |
| F010 | billing `getServices` returns cost | Still present (not in a source card; same defect class) | `serviceActions.ts` getServices selects `sc.cost`, `sc.cost_currency` (about `:520-530`) with no check seen at planning time. |
| F011..F020 | Shared infra and sibling surfaces | New work | See features.json. |

Not found: the group summary mentions "QBO catalog import", but none of the six source cards cites an import path, and no catalog-import action was located in `packages/integrations/src/actions` during planning. The only integrations catalog reader is `getServices` (F008). If the implementer finds a QBO item-import path that reads or writes `service_catalog` without a permission check, add a feature for it.

## Decisions

- (2026-11-12) Put the shared project-record authorization in `@alga-psa/authorization` (like the ticket one) because inventory, which owns `addMaterial`, sits below projects; re-export from projects.
- (2026-11-12) Omit cost/stock columns from the SELECT rather than nulling them, so a forged or inspected response never carries the keys.
- (2026-11-12) Default for billing material wrappers: lock to MSP principals. No client-created-materials feature is known; only add a portal action if a live caller is found.

## Discoveries / Constraints

- `withAuth` gives authentication and tenant only (`packages/auth/src/lib/withAuth.ts`); it does not authorize resources.
- Billing consumes `ticket_materials` by `tm.client_id` (`packages/billing/src/lib/billing/billingEngine.ts:~7429`) and `project_materials` (`:~7355`), so a wrong client on a material is a direct invoice-misrouting path.
- Contract test `packages/inventory/src/lib/materialAuthorizationParity.contract.test.ts` pins the old coarse gates by source string; update it with the change, but do not count it as behavioral coverage.
- Quote UI uses `cost`/`cost_currency` from the picker for markup (`QuoteLineItemsEditor.tsx:240-246,668-690`) and `QuoteForm.tsx:728` sends them back for persistence: resolve server-side (F019).
- Staging install/undo (`inventory/src/lib/staging.ts:~769,806`) call `addMaterial` / `removeMaterialInTransaction` without client_id; confirm its calling actions authorize the project.

## Commands / Runbooks

- Find all material action surfaces: `grep -rnE "addMaterial\(|listMaterials\(|deleteMaterial\(|updateProjectMaterialBilling\(|removeMaterialInTransaction\(" packages server/src -g '*.ts' -g '*.tsx'`
- Find catalog readers: `grep -rn "service_catalog" packages -g '*.ts' -l` and `grep -rn "select('sc\.\*')" packages -g '*.ts'`
- Existing DB tests to extend: `packages/inventory/src/lib/materials.db.test.ts`, `materialsAllocation.db.test.ts`.

## Links / References

- Plan standards: `docs/AI_coding_standards.md`
- Ticket authz model: `packages/authorization/src/ticketRecordAuthorization.ts` (`authorizeTicketRecordAccess`)
- Project authz today: `packages/projects/src/lib/projectReadAuthorization.ts`
- Permission catalog: `server/migrations/utils/permissions/catalog.cjs`
- Original PRs: #4029, #4007, #4095, #4184, #4232, #4306

## Open Questions

- Operational-choice permission for technician pickers (see PRD).
- Whether to add a DB constraint tying material client to parent client.

## Draft implementation on `ecd1fe7b1a`

| Finding or feature | Disposition and evidence |
|---|---|
| F001 | Ticket list, add, delete and edit already called the kernel at baseline `packages/tickets/src/actions/materialCatalogActions.ts:188,232,307,352`. The new wrappers share the material-owner boundary and keep the decision in their operation transaction. REST ticket POST already checked update scope at baseline `server/src/lib/api/controllers/ApiTicketController.ts:1781`. Its check now runs against the locked ticket before the insert in that transaction. T001 and T016 cover hidden and allowed calls. |
| F002, F016 | The canonical add locks the parent, rejects conflicting input and uses only the resulting client. Public action types and form payloads omit client attribution. T002 covers both parents, stock and actual billing selection. T003 holds a concurrent parent-client update open and verifies the material write waits, then uses the committed client. |
| F003, F015 | Billing list already attempted record scope at baseline `packages/billing/src/actions/materialActions.ts:76,138–144`. The add and delete wrappers lacked that decision. All six use MSP billing permissions and authorize the real record in the operation transaction. T004–T005 cover denial for a portal principal with coarse grants and for bundle-restricted MSP users. The portal test checks the serialized unit, ledger and material row. |
| F004, F012–F014 | At baseline, `packages/projects/src/actions/materialCatalogActions.ts:118,183` already checked project read scope. Writes at lines 223, 267 and 305 consulted read scope only. The project façade evaluates read or update, returns a common denial for missing and hidden projects, and is re-exported through the projects package. T006–T008 cover hidden projects, update-only narrowing, stock effects, foreign material IDs and the re-export. Staging install and undo authorize inside the stock transaction and keep per-line commits. |
| F005, F011, F018 | Ticket catalog selection already required MSP service and inventory read in the baseline. The shared projection applies the same combination to project and ticket material pickers, prices and unit choices. Inventory stock-unit choices expose the ID, serial and MAC used in the dropdown. T009 and T011 exercise both surfaces and prove cost keys are conditional on the additional update grant. |
| F006, F010 | Baseline `packages/billing/src/actions/serviceActions.ts:232,297–315,489,609–610,662` already required commercial read and masked unauthorized response costs with nulls. It still selected the internal columns. Billing now uses the shared catalog projection with conditional SQL columns, keeping price-book activation, currency pricing, image scope, tax and pagination. T010 and the picker SQL contract cover both grant levels. |
| F007–F009 | The baseline generic selectors had a commercial gate, but selected the entire catalog row. Project and scheduling choices now require MSP service read and select five fields. Integrations also select SKU, an identifier used by the QBO, Xero and CSV accounting-mapping screens. T012 covers all three and checks exact keys. |
| F017 | Material list SQL includes acquisition cost and currency only with MSP service update. Project add and edit views hide the cost field when the projection omits it. T013 covers ticket and project lists. |
| F019 | Baseline `packages/billing/src/models/quoteItem.ts:292–294` preferred some catalog costs but fell back to caller cost when the catalog value was null. Normal create and service reselection now snapshot the tenant catalog value, and ordinary edits preserve snapshots. Copies with a live catalog reference use its current cost. A trusted copy of a deleted catalog line and an external order import can preserve their stored snapshot. The quote editor applies markup only with a visible cost. T014 includes DB persistence and a rendered UI check. |
| F020 | Supplementary wrapper, tenant and REST contracts use the shared permission and record gates and public input shape. T015 accompanies the behavioral tests. |
| F021 | QBO item import exists in billing. Its execute action previously required catalog create only, while its service also calls `Service.update` for mapped drift. The mixed import now requires both create and update in addition to the accounting execute grant. Preview requires the existing accounting catalog permission and selects/exposes cost only for catalog editors. T017 covers both changes. |

### Decisions and scope details

- The PSA Technician default already includes MSP `service:read` in `server/migrations/utils/permissions/catalog.cjs:302`. Project `TaskForm` consumes service identifiers and names through `loadServiceOptions`. Scheduling's generic selector feeds availability settings. The time-entry form uses `fetchServicesForTimeEntry` in `packages/scheduling/src/actions/timeEntryServices.ts:185`, which already checks `time_entry:read` and selects names, billing methods and tax metadata. Keep that narrower time-entry grant and keep the project catalog operation closed to governed seat technicians. No default role changes.
- Billing material wrappers remain exported from `packages/billing/src/actions/index.ts` for compatibility. The material UIs use their native ticket or project actions. No portal material consumer was found in the repository. Billing wrappers keep their billing audience and coarse action grants, plus the owning record decision.
- `stock_movements` has no `client_id` column. Its consumption row links to the material by source type and ID. Serialized consumption additionally writes the parent-derived client to the delivered stock unit. Attribution is captured when the material is created. The plan introduces no migration or historical reattribution.
- Serialized return-to-stock already checks the actual consuming material's parent update scope within its write transaction in `packages/inventory/src/actions/restockReturnActions.ts:44–82`. A rejection rolls back the stock reversal as well as the material removal.

### Verification

- Migrated Postgres workspace run passed 113 tests in eight files. Command was `TEST_DB_PORT=5432 TEST_DB_NAME=test_material_authz node scripts/run-workspace-db-tests.mjs materials.db.test materialCatalogActions.db.test ticketMaterialBillingModeCore.db.test stagingActions.db.test materialsAllocation.db.test staging.db.test assetOwnershipEntryPoints.db.test ticketMaterialsRest.db.test`. Targeted worktree evidence is in `test-results/workspace-db/evidence.json`. It records a dirty working tree because the test preceded the draft commit.
- Server Vitest with explicit unit filters passed 117 tests in 11 files, including the ticket and project REST unit contracts, controller and service tests, wrapper tests, and the project material drawer. Filters were `src/test/unit/api/ticketMaterials`, `src/test/unit/api/projectMaterials`, `src/test/unit/tickets/ticketCatalogCategoryQuery`, `src/test/unit/api/quoteItemSchemas`, `../packages/projects/tests/projectMaterialsDrawer`, `../packages/projects/src/actions/materialCatalogActions.test` and `../packages/tickets/src/actions/materialCatalogActions.authorization` with `SKIP_DB_TESTS=1`.
- `npm -w @alga-psa/billing test -- materialActions.readAuthorization billingSmallTenantScoped qboItemImportActions qboItemImportService QuoteLineItemsEditor.cost QuoteForm.locations serviceActions.pickerAuthz` passed 52 tests in seven files.
- `npm -w @alga-psa/inventory test -- materialAuthorizationParity` passed nine tests. The standalone projects run for `materialCatalogActions.test serviceOptions.test` passed 23, and the tickets run for `materialCatalogActions.authorization` passed 12. Some tests also ran in the focused server invocation.
- The direct CE build reached app compilation, then Turbopack failed to traverse the owner-only `secrets/tenants` directory. The standalone tickets package's `npm -w @alga-psa/tickets run build` script reports that tsup has no input files. The app's supported dependency target is `nx build-deps server`.
- A focused migrated-DB follow-up passed 35 tests after strengthening authorized project stock restoration, staging undo and serialized-client coverage. The full-run evidence was retained in `/tmp/material-db-full-evidence.json` before the runner replaced its report with the follow-up.
- Direct Vitest execution of `src/test/integration/projectMaterialsApi.integration.test.ts` and `src/test/integration/ticketMaterialsApi.integration.test.ts` passed all 16 tests on disposable `test_material_api_regression`. These call the actual route controllers in-process with real API-key RBAC, inventory, and delivery hooks.
- `NX_DAEMON=false npm exec -- nx build-deps server` passed all 74 tasks, including cache hits. The plain CE app build failure was retried with an empty mount over `secrets/tenants` in a private build namespace. Both the isolated CE build and the EE webpack build were launched without running the app.
- The expanded billing regression invocation added the picker label and sibling reader authorization tests. `npm -w @alga-psa/billing test -- serviceActions materialActions.readAuthorization billingSmallTenantScoped qboItemImportActions qboItemImportService QuoteLineItemsEditor.cost QuoteForm.locations` passed 80 tests in ten files.
- `NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/<package> run typecheck` passed for authorization, inventory, integrations, scheduling, projects, tickets, and billing, including billing's tooling types.
- The broad `NODE_OPTIONS=--max-old-space-size=8192 npm -w server run typecheck` exhausted its Node heap and exited 134. A follow-up `tsc -p server/.next-dev-material-check/tsconfig.json` passed. Its temporary config extended `server/tsconfig.json`, disabled incremental output, and included the server declarations and the four changed REST controller and service entry points.
- The full EE webpack build was stopped at 21 minutes when the VM nearly exhausted swap. It exited 143 with compilation still running. The workspace had sufficient memory to continue the isolated CE build and targeted checks.
- The isolated `NX_DAEMON=false NEXT_DIST_DIR=.next-dev-material-authz-ce npm run build:ce` retry exited 0. Turbopack compiled the production app, generated 78 static pages and finalized the build. Isolation changed only that build process's mount view of the owner-only tenant secrets directory. The repo's Next configuration skips integrated type validation, so the separate package and scoped server checks provide typecheck evidence.

### Draft review repairs

- Quote revision creation, version lists, and MSP acceptance apply the shared quote cost projection to hydrated items before returning them. A version list checks the permission once and projects every version. Action tests exercise both response keys with and without MSP `service:update` and confirm projection leaves the model's snapshots intact.
- F010 billing `getServices` requires MSP `service:read` before price-book activation. The shared detail projection also requires that grant. The commercial picker retains the existing billing-read rule. The migrated DB test exercises a billing-only principal, an update holder without service read, a service reader, and a service reader with update.
- The shared by-ID boundary returns the same denial for missing, foreign-tenant, and inaccessible materials. Ticket edit rejects an unresolved material before querying editable fields. Deletion maps a row that disappears before removal to the same denial. DB regressions compare the matching outcomes and persisted material, stock-level, and movement rows. A ticket unit test also checks that the missing ID stops the edit at the first lookup.
- `TEST_DB_PORT=5432 TEST_DB_NAME=test_material_authz node scripts/run-workspace-db-tests.mjs materialCatalogActions.db.test ticketMaterialBillingModeCore.db.test assetOwnershipEntryPoints.db.test` passed 52 tests across three files.
- `npm -w @alga-psa/billing test -- quoteActions.test serviceActions materialActions.readAuthorization billingSmallTenantScoped` passed 126 tests across seven files after updating the template test's expectation for the trusted null snapshot on a custom item. The ticket authorization suite passed 13 tests, the project wrapper suite passed 21, and the inventory authorization contract suite passed 9.
- `NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/<package> run typecheck` exited 0 for authorization, inventory, projects, tickets, and billing, including billing tooling types. Verification used direct test runners and the existing Postgres infrastructure.
