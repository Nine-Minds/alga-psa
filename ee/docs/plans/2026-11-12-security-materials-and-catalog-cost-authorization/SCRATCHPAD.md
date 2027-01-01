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
| F017 | Material list SQL includes acquisition cost and currency only with MSP service update. Project add and edit views keep the "Catalog unit cost" field and show "Not configured" when the projection omits it. T013 covers ticket and project lists. |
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

## Published-branch repair from `ad805a9d16d9`

### Repair decisions and baseline evidence

- Quote reorder applies the same MSP `service:update` projection as item add and update. It checks the permission once after the authorized reorder and removes both cost keys from every returned row when the check fails. The model still reloads the trusted snapshots and preserves the requested order.
- Project material DELETE uses `{"error":{"code":"NOT_FOUND","message":"Project material not found"}}` for all three concealed cases. The controller passes the endpoint message to the existing project gate for its two not-found branches. The gate's default message still applies to list and add. API validation, coarse and record-level update denials, and service failures use their existing responses.
- Before the repairs, `quoteActions.test.ts` showed `cost` and `cost_currency` on both unauthorized response lines. The focused PostgreSQL quote test also found the persisted 2700 acquisition cost on the first returned line. The unit controller and PostgreSQL REST tests each received `Project not found` for the hidden project and `Project material not found` for the missing and mismatched material IDs. The REST fixture installs the real EE kernel because the default Vitest edition uses the CE kernel. Bundle rules persist in PostgreSQL.
- The app server was already up when the repair began. Seattle's source repair restarted it after the initial stop attempts. The card's `dev-server` service was suspended and the user source timer and reconcile service were stopped. PostgreSQL remained available on loopback. When ready to start browser review, enable the card's `dev-server` service with `alga-dev workflow-set-service-enabled`, restore `alga-workspace-source.timer` with `systemctl --user start`, and confirm the running revision with `alga-workspace-source check`.

### Reproduce the in-process checks

The quote and REST suites recreate their named disposable databases using the checkout's migrations. Keep the targets on `127.0.0.1:5432` in the card VM and keep them separate from `server`. The workspace DB lane expects an already migrated test database. Verify `current_database()` and `knex_migrations` against the checkout and confirm there are no other users of the target before running it.

```sh
npm -w @alga-psa/billing test -- quoteActions.test serviceActions \
  materialActions.readAuthorization billingSmallTenantScoped qboItemImportActions \
  qboItemImportService QuoteLineItemsEditor.cost QuoteForm.locations

(cd server && SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run \
  src/test/unit/api/projectMaterials src/test/unit/api/ticketMaterials \
  src/test/unit/tickets/ticketCatalogCategoryQuery src/test/unit/api/quoteItemSchemas \
  ../packages/projects/tests/projectMaterialsDrawer \
  ../packages/projects/src/actions/materialCatalogActions.test \
  ../packages/projects/src/lib/serviceOptions.test \
  ../packages/tickets/src/actions/materialCatalogActions.authorization)

(cd server && TEST_DB_PORT=5432 TEST_DB_NAME=test_material_repair_rest \
  ../node_modules/.bin/vitest run src/test/integration/projectMaterialsApi.integration.test.ts \
  src/test/integration/ticketMaterialsApi.integration.test.ts)

(cd server && TEST_DB_PORT=5432 TEST_DB_NAME=test_material_repair_quote \
  ../node_modules/.bin/vitest run src/test/integration/quoteLineImages.integration.test.ts \
  src/test/unit/api/quoteAuthorizationParity.contract.test.ts)

TEST_DB_PORT=5432 TEST_DB_NAME=test_material_authz \
  node scripts/run-workspace-db-tests.mjs materials.db.test materialCatalogActions.db.test \
  ticketMaterialBillingModeCore.db.test stagingActions.db.test materialsAllocation.db.test \
  staging.db.test assetOwnershipEntryPoints.db.test ticketMaterialsRest.db.test

npm -w @alga-psa/inventory test -- materialAuthorizationParity
npm -w @alga-psa/scheduling test -- timeEntryServicePickerFilters timeEntryServiceDefaults
```

To replay the original failures, apply only the four test-file changes from this repair to a separate checkout at `ad805a9d16d9`. Use private test databases migrated from that checkout. Add `-t 'projects every reordered item'` to the billing command, `-t 'same public DELETE'` to the server unit command, `-t 'conceals missing'` to the REST command, and `-t 'reorders saved quote lines'` to the quote integration command. The restricted quote response contains both cost keys on the baseline. The hidden project produces the different 404 message in both baseline DELETE tests.

### Prepare Human Review

Use the published repair HEAD when preparing the new guide. The existing `http://100.111.243.94:3020/index.html` and recordings under `/home/alga/review/a7c35896-ab28-4c7b-b5a9-dcc534d0bccd` capture the earlier `ad805a9d16d9` revision. Replay the Materials panels on [TIC1007](http://100.111.243.94:3000/msp/tickets/9d3919c8-bfbf-447d-9558-1f628969aebe) and [PROJECT0001](http://100.111.243.94:3000/msp/projects/f14d0bfb-51d5-4e20-a1f2-145c4c62e512). Search for `REVIEW-A7C-CABLE` (Review Ethernet Patch Cable) in each picker. Read-only queries found all three fixtures and zero matching material lines on either parent. The cable's acquisition cost is 640 USD minor units and stock tracking is off. Use the seeded tracked Patch Cable and Serialized Router from the REST suite for stock evidence, or create equivalent disposable browser data.

| Plan coverage | Fixture and expected result |
|---|---|
| F001–F004, F012–F016, F020 and T001–T008, T015–T016 | Use an MSP principal with the relevant coarse permission and a published client-scoped bundle. In-bundle ticket and project operations succeed. Out-of-bundle list, add, edit and delete fail without changing rows or stock. Test project billing options and commands by material ID. For billing wrappers, give the MSP principal `billing:read`, `billing:create` and `billing:delete` as needed. A portal Client Admin is denied even with portal billing grants. REST rejects a client override, and the core rejects a conflicting override and waits on a concurrent parent-client update. Keep project and ticket parents assigned to different clients when comparing billing selection. |
| F002, F004, F015–F016 and T002–T004, T006 | Add two units of the tracked product from an on-hand quantity of five. The material takes the locked parent's client and stock falls to three. Match the consume ledger entry through `source_doc_id` and confirm the delivered serialized unit takes the same client when exercising the serial fixture. An authorized delete returns stock to five and writes a linked `return_restock` movement. A denied operation preserves material, level, ledger and serialized-unit state. Exercise staging install and undo with project update and owning-project scope. Install also requires billing create. Inspect stock and installed material at each step. |
| Project REST DELETE repair and F012 | With the project-update grant, compare the full body and 404 status for a missing material UUID, an existing material under the wrong project UUID, and the same material under its real project UUID with the bundle-restricted key. The unit test verifies the deletion service receives zero calls. PostgreSQL verifies rows, stock levels and movements after each denial. The unrestricted key returns 204 and restores stock. Malformed UUIDs still produce 400, coarse update denial produces 403, and billed deletion produces 409. |
| F005–F011, F017–F018 and T009–T013 | Compare MSP users with and without `service:read` and `inventory:read` in ticket and project material pickers, rates and serialized-unit choices. Both grants enable the ticket selector. The project selector needs `service:read`; `inventory:read` adds stock values and unit choices. Add `service:update` to see cost and currency in cost-bearing responses. Inspect exact keys in material lists and in project, scheduling and integration operational choices. Billing's commercial picker admits billing readers. Billing catalog detail requires service read. Compare billing pagination and item identity with and without the cost grant. |
| F019 and T014 plus the reorder repair | Use a draft quote with two catalog products and distinct cost/currency snapshots. With billing read/update and without service update, reorder both lines and inspect the action payload for absence of both cost keys. Give the second editor MSP service update, reorder again and inspect both values. Compare persisted order and snapshots after each action. The database fixture uses 4000 USD and 2700 EUR. Exercise add, edit, revision, version listing and acceptance using the existing quote tests. Confirm markup remains usable with visible costs and disappears with concealed costs. |
| F021 and T017 | Enable the QBO item import in EE and use an MSP principal with `accounting_integrations:catalog_read` to preview a new item and a mapped item with drift. Preview includes purchase cost and previous cost only with `service:update`. Execute requires `accounting_integrations:exports_execute` and both `service:create` and `service:update`. Attempt mixed import with create only, update only, and both. The first two are denied. With both, the new row is created and the mapped row is updated. The tests exercise in-process substitutes, so use a connected sandbox company to verify OAuth and live traffic separately. |
| Default roles and T012 | With PSA Project Manager, try Project Materials on a writable project. The default role has project update and service read. Products can be picked and added without further grants; add `inventory:read` to see stock and choose serialized units, and `service:update` only for the cost-visible comparison. With PSA Technician, verify the task service selector on an accessible project and choose a service in time entry. Default service read and time-entry read cover the respective selectors. Project task edits require project update where the workflow permits it. For ticket materials, supply explicit inventory read and use an accessible writable ticket. A governed seat technician remains denied the project materials operation. |

Start the browser step with the two repaired responses and the two baseline replay fixtures. Use test-only identities and remove any new unbilled replay lines. Browser playback and attachment of the updated HTML belong to Prepare Human Review. The direct tests invoke the API and action code in-process and leave browser navigation and live QBO verification for that review.

### Current verification results

| Check | Result |
|---|---|
| Billing regression | 169 passed in 11 files. The reorder tests cover both response projections, one cost permission check, coarse billing denial, missing quote and bundle-hidden quote. |
| PostgreSQL quote reorder | The focused case passed on `test_material_repair_quote`. Both orders persisted with both snapshots intact. The unauthorized result omitted both cost keys from both rows. The full quote line integration and quote API authorization contract run passed 42 tests across two files. |
| Workspace database | 113 passed in eight files on `test_material_authz`. The database's 1524 migration names matched the checkout. The report in `test-results/workspace-db/evidence.json` identifies the starting commit and the dirty repair tree tested before commit. |
| PostgreSQL project DELETE | One focused test passed on `test_material_repair_rest` with the EE kernel. All three 404s matched and each denial preserved the complete material, level and ledger rows. The 204 restored on-hand stock from three to five and added the linked return movement. Both disposable integration databases applied 1524 migrations. |
| Inventory and scheduling | The material authorization contract passed nine tests. The scheduling service selector and defaults run passed 13 tests in three files. |
| Types | `NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/<package> run typecheck` passed for authorization, inventory, integrations, scheduling, projects, tickets and billing. The scoped server check passed with `NODE_OPTIONS=--max-old-space-size=8192 node_modules/.bin/tsc -p server/.next-dev-material-check/tsconfig.json`. Its local config extends `server/tsconfig.json`, turns off incremental output, sets `noEmit`, and includes `next-env.d.ts`, `src/**/*.d.ts`, and the project and ticket REST controller and service entry points. |
| Server unit and contract tests | 121 passed in 12 files, including the project materials controller and service, ticket REST contracts and service, both material action families, the project drawer and service options. |
| PostgreSQL project and ticket REST suites | 16 passed in two files on `test_material_repair_rest`. This also verified billed DELETE refusal, read-only API key denial, serialized delivery and authorized REST creation. |

The local logs and workspace DB evidence are under `/home/alga/.local/state/alga-workspace/material-authz-repair/`. The `red-*` logs capture the original failures. The `billing-final.log`, `rest-integration.log` and `green-quote.log` files capture the repaired behavior.

The CE production build exited 0. Nx completed 74 dependency tasks, Turbopack compiled the app, and Next generated all 78 static pages. The build uses a private mount namespace with an empty directory over the owner-only tenant secrets directory for Turbopack traversal. The host secrets directory stays in place. Run the build as the checkout user inside that namespace.

```sh
empty_secrets=$(mktemp -d)
sudo unshare --mount --propagation private bash -c '
  mount --bind "$1" "$2/secrets/tenants"
  cd "$2"
  exec runuser -u alga -- env NX_DAEMON=false NEXT_BUILD_CPUS=2 NEXT_DIST_DIR="$3" npm run "$4"
' bash "$empty_secrets" "$PWD" .next-dev-material-repair-ce build:ce
rmdir "$empty_secrets"
```

The dedicated server typecheck supplies type evidence for the touched REST code. The build configuration skips integrated type validation.

The isolated EE Webpack `build:ee` attempt ran in a transient systemd service with a 22 GiB memory limit, 512 MiB swap limit and 24-minute runtime limit. It reached that time limit during optimized production compilation. The service stopped with result `timeout` and the launcher exited 1. The CE build and in-process EE bundle tests passed. EE production build completion remains unverified.

`git diff --check` passed. The server was stopped at the final check. The historical review guide and replay fixtures were preserved.

## After merging main (2026-12-28)

- `packages/clients/src/lib/billingHelpers.ts#getServicesAsync` was another catalog reader that returned `cost` and `cost_currency` to callers without `service:update`. It now omits both keys. Regression case: `F011 client default-service chooser returns cost keys only with service:update`.
- The project material picker, price and stock-unit readers check main's seat closure before the caller's permissions, as main did.
- `materialCatalogActions.db.test.ts` moved from `packages/projects/src/actions` to `server/src/test/integration/inventory/projectMaterialCatalogActions.db.test.ts`. Its billing imports created an Nx cycle (`billing -> opportunities -> projects`).
- `getProjectBillingOverview` returned a project's total material cost without a record check. The repair round below added the check.

## Repair round (2027-01-01)

Merged `origin/main` at `9a41f92d3b`, then:

- Cost rule: one definition, `hasCatalogCostAccess` in `packages/authorization/src/catalogCostAccess.ts`, used by the catalog query, `auth/lib/catalogCostPolicy` and the quote actions. Surfaces this branch covers omit the keys. Other main callers of `catalogCostPolicyForUser` still answer null.
- Quote writes take catalog cost from the catalog and ignore a caller's cost. A custom line's stored cost is kept from the template. A submitted cost from a user who cannot see it is refused, so a tab opened before the deploy asks for a refresh.
- Project picker: `canReadProjectMaterialCatalog` (MSP and `service:read`) with the `projectMaterial` projection. The ticket picker is unchanged. A serialized product picked without `inventory:read` fails with `projects:errors.material.serialUnitNeedsInventory`.
- Billing overview: record check through `authorizeProjectRecordAccess`, which is now listed as a read entry point in `coverageDefinitions.ts`.
- Where main and this branch differ, the stricter gate was kept: the project picker no longer admits a `billing:read`-only user, and the projects, integrations and scheduling `getServices` choosers carry no rate or cost. Main's `coManagedSeatCommercialLookups.db.test.ts` expectations were updated for this.
- Unchanged, for a later decision: stock-conflict messages still state quantities to a user without `inventory:read`. Other actions in `projectBillingConfigActions.ts` still lack the project record check.
- `quoteDecisionService.integration.test.ts` needs `DB_USER_ADMIN`, `DB_PASSWORD_ADMIN`, `DB_USER_SERVER`, `DB_PASSWORD_SERVER`, `DB_PORT=5432` and matching `TEST_DB_NAME`/`DB_NAME_SERVER`.
- `run-workspace-db-tests.mjs` recreates `TEST_DB_NAME` from the checkout's migrations before it runs.

Verification results for this round are recorded in the PR description.
