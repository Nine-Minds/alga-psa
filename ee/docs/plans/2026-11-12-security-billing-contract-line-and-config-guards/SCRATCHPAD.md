# Scratchpad - Restrict contract-line, rate and billing-configuration actions and REST routes to authorized MSP principals

- Plan slug: `2026-11-12-security-billing-contract-line-and-config-guards`
- Created: `2026-11-12`
- Main re-read at: `88c634d5b5` (read-only)

## What This Is

Working log for implementation. `source-findings.md` is the lossless copy of the 13 source cards (17 findings); do not edit it. Append decisions and per-finding verification results here.

## Decisions

- (2026-11-12) Reuse and generalize the existing guard `assertMspContractBillingPermission` / `assertContractLineMutationAuthorized` in `packages/billing/src/lib/billing/contractAuthorization.ts` (already used by `contractActions.ts` and `contractLineMappingActions.ts`) instead of inventing a new helper. This is the "shared MSP contract-line authorizer" the cards refer to.
- (2026-11-12) Audience check uses `isMspPrincipalUserType` from `@alga-psa/types` (internal | service), as `checklistTemplateActions`, `materialCatalogActions`, `projectActions` already do.
- (2026-11-12) Document templates: guard with MSP principal + `billing_settings:{read,update,delete}` (existing catalog rows are `msp:true, client:false`, same default grants as billing for Admin/Finance). Avoids a catalog migration. Revisit if a dedicated `document_template` resource is preferred (open question in PRD).
- (2026-11-12) REST: build the guard on `hasApiContextPermission` (`server/src/lib/api/middleware/apiContextPermission.ts`), which already intersects effective user and via-principal. Do not call `hasPermission(context.user)` directly in controllers.
- (2026-11-12) Guards go outside per-item try/catch in bulk handlers (bulkRemoveServicesFromPlan / bulkAddServicesToPlan swallow thrown errors into results[]).

## Per-finding verification on main (88c634d5b5)

All still present (none apparently fixed); line numbers are current main.

| # | Finding | Status | Evidence |
|---|---|---|---|
| 1 | createCustomContractLine | present | `contractLinePresetActions.ts:857`; check is only `hasPermission(user,'billing','create')` at ~869; inserts at ~935-981 with caller `contractId`; no principal/owner check |
| 2 | updateContractLineService | present | `contractLineServiceActions.ts:321`; sole check `hasPermission(...'update')` ~334 outside the transaction; no owner resolution |
| 3 | getContractLines | present | `contractLineAction.ts:55`; `hasPermission read` ~68 (skipped when E2E_AUTH_BYPASS), then `ContractLine.getAll` |
| 4 | updateContractLine | present | `contractLineAction.ts:213`; `hasPermission update` ~226 then `updateContractLineInTransaction` |
| 5 | updateBillingCycle | present | `billingCycleActions.ts:90`; `hasPermission update` ~96; no client comparison |
| 6 | getContractRevenueReport | present | `contractReportActions.ts:250`; `hasPermission read`; tenant-wide queries |
| 7 | listCostRates | present | `costRateActions.ts:105`; `hasPermission read`; returns all internal users |
| 8 | upsertCostRate | present | `costRateActions.ts:157`; `hasPermission update` (deleteCostRate :186 and checkCostRateWorkedTimeImpact :216 identical) |
| 9 | updatePlanService (API) | present | `ApiContractLineController.ts:329`; no guard |
| 10 | bulkDeletePlans | present | `ApiContractLineController.ts:912`; no guard; alias `bulkDeleteContractLines` ~1075 delegates |
| 11 | bulkRemoveServicesFromPlan | present | `ApiContractLineController.ts:973`; no guard; per-item try/catch swallows errors |
| 12 | upsertPlanServiceConfiguration | present | `contractLineServiceConfigurationActions.ts:439`; `billing:create` only ~445, existing read ~451, update branch calls `updateConfiguration` |
| 13 | listContracts (API) | present | `ApiContractLineController.ts:494`; no guard (getContract ~603 does call requireBillingPermission) |
| 14 | ApiContractLineController.create | present | `ApiContractLineController.ts:233`; also update/delete/addContractLine/removeContractLine unguarded |
| 15 | ApiContractLineController (class-wide) | present | only createContract/getContract/updateContract/deleteContract/assignment handlers call requireBillingPermission; list/create/update/delete, service ops, bulk, analytics, client-contract-line, template ops do not |
| 16 | saveDocumentTemplate | present | `documentTemplateActions.ts:102`; `hasPermission billing update` ~109; same for list/default/clear/delete |
| 17 | requireBillingPermission | present | `ApiContractLineController.ts:587-597`; `hasPermission(context.user...)` imported from `../../auth/rbac` |

## Discoveries / Constraints

- (2026-11-12) `contractActions.ts` already runs every action through `assertBillingPermission` (= `assertMspContractBillingPermission`) and `addContractLine`/`removeContractLine`/`updateContractLineRate` use `assertContractLineMutationAuthorized`; the card findings are for the sibling files that never adopted it.
- (2026-11-12) `authorizeMembershipWrite` (`contractLineMembership.ts:407`) is the existing create-vs-update classifier under `FOR UPDATE` on the line; `addServiceToContractLine` and `bucketOverlayActions` use it; `upsertPlanServiceConfiguration` and the hourly/bucket/user-type upserts do not. It checks `hasPermission` only (no principal guard).
- (2026-11-12) Catalog (`server/migrations/utils/permissions/catalog.cjs:~91-102`): `billing` create/read/update have BOTH an MSP row and a client row (client:Admin create/update, client:Admin+Finance read); `billing:delete` is MSP-only. `billing_settings` is MSP-only. `hasPermission` (`packages/auth/src/lib/rbac.ts:~72-105`) filters by user type but accepts the client row for a client principal.
- (2026-11-12) `getContractLines`, `getContractLineById`, `getContractLineFixedConfig` skip the permission check when `E2E_AUTH_BYPASS === 'true'`. The shared guard must not let the bypass skip the principal/tenant check.
- (2026-11-12) No client-portal package imports `billingCycleActions`, `contractLineAction`, `contractReportActions`, `costRateActions`, `documentTemplateActions`, `contractLineServiceActions` or `contractLinePresetActions` (grep outside `packages/billing`); only billing dashboard components and tests do. `packages/clients/src/lib/billingHelpers.ts` uses model-layer `getContractLines`, not the action.
- (2026-11-12) API keys can only be created by internal users (`apiKeyActions.createApiKey` excludes client users), so the REST gap is under-privileged internal keys and service principals, not client users.
- (2026-11-12) Sibling files with the same bare `hasPermission(user,'billing',...)` pattern: contractLineSaveAction, contractLineMappingActions (reads), contractLineUnitPricingActions, contractPricingScheduleActions, contractTemplatePriceSetActions, rateReviewActions, serviceRateTierActions, bucketOverlayActions, bucketPoolActions, hourBlockActions, prepaidBlockActions, contractWizardActions. Invoice/tax actions are used by client-reachable flows and are out of scope here (invoice plan).
- (2026-11-12) Existing action tests often mock `withAuth` and `hasPermission` and pass `{ user_id }` with no `user_type`; they need internal-user fixtures once guards read `user_type`/`tenant`. Example DB-test pattern: `packages/billing/src/actions/__tests__/contractLineSaveAction.authz.db.test.ts` (opt-in via `CONTRACT_LINE_SAVE_DB_TESTS=1`); unit pattern: `lib/billing/__tests__/authorizeMembershipWrite.test.ts`.
- (2026-11-12) Other handlers named in the requireBillingPermission card (asset audit/custody, document attach, RMM sync/device-sync) are owned by sibling plans; check them rather than duplicating.

## Commands / Runbooks

- Find unguarded exports: `grep -n "hasPermission(user" packages/billing/src/actions/*.ts` and compare against files importing `contractAuthorization`.
- Enumerate controller operations: `grep -n "^  [a-zA-Z]*() {$" server/src/lib/api/controllers/ApiContractLineController.ts`.
- Routes using the controller: `grep -rl ApiContractLineController server/src/app --include=route.ts` (28 files).
- Coverage check for this plan: `python3 <scratchpad>/coverage.py 2026-11-12-security-billing-contract-line-and-config-guards @billing-contract-line-and-config-guards`.

## Links / References

- Standards: `docs/AI_coding_standards.md`
- Guard: `packages/billing/src/lib/billing/contractAuthorization.ts`
- Classifier: `packages/billing/src/lib/billing/contractLineMembership.ts` (`authorizeMembershipWrite`)
- REST helper: `server/src/lib/api/middleware/apiContextPermission.ts`
- Predicates: `packages/types/src/constants/userTypes.ts`
- Sibling plans: `2026-11-12-security-api-key-principal-scope-propagation`, `2026-11-12-security-asset-groups-custody-and-audit-authz`, `2026-11-12-security-rmm-and-documentation-integration-authz`, `2026-11-12-security-invoice-lifecycle-and-permissions`

## Open Questions

- `billing_settings` vs a new dedicated document-template permission (needs catalog migration).
- Any current or planned client-portal consumer of the guarded actions (re-verify with F034).

## Draft source review

The draft is based on `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. The source locations below refer to that revision. Billing action paths are relative to `packages/billing/src/actions/`. Controller paths are relative to `server/src/lib/api/controllers/`.

| Finding | Current-source disposition | Regression |
|---|---|---|
| 1. Custom line creation | `contractLinePresetActions.ts:527` was already checking contract client scope at line 545. Its permission check still accepted the client audience. Creation now requires MSP `billing:create` inside the transaction, then locks the target contract before any inserts. | T002 |
| 2. Line-service update | `contractLineServiceActions.ts:278` had an outside-transaction permission check and a client-scope check at line 300. The update now authorizes the owning contract or template under lock and reads and writes the configuration on the transaction connection. An existing hourly configuration can be updated with `billing:update`. | T003, T004 |
| 3. Tenant-wide line list | `contractLineAction.ts:58` accepted a client billing grant and skipped the whole check under the E2E bypass. The shared MSP guard applies in both modes. | T001, T006 |
| 4. Line update | `contractLineAction.ts:232` used the generic billing grant and a client-scope check. The write now locks and authorizes the line and actual owner, including a destination contract supplied in a live-line update. | T003, T004 |
| 5. Billing cadence change | `billingCycleActions.ts:90` still used the generic update grant before reading client settings. The family now uses the MSP boundary before touching cadence data. | T007, T015 |
| 6. Revenue report | `contractReportActions.ts:253` used the generic grant. Since the original review it also gained a report-catalog gate at lines 258–262. The five reports now apply the MSP billing read guard first and retain catalog and record-scope restrictions. | T008 |
| 7. Cost-rate listing | `costRateActions.ts:105` used the generic read grant and queried internal users and rates. The MSP guard now precedes the query. | T009 |
| 8. Cost-rate writes | `costRateActions.ts:157` and the delete and impact actions used the generic update grant. Each now requires MSP `billing:update`. | T009 |
| 9. REST service update | `ApiContractLineController.ts:332` lacked an operation permission. It and its alias now enforce `billing:update` before parsing. | T011, T014 |
| 10. REST bulk delete | `ApiContractLineController.ts:1004` lacked a permission check. Both HTTP methods and controller names now reach the `billing:delete` guard before body processing. | T011, T012, T014 |
| 11. REST bulk removal | `ApiContractLineController.ts:1065` lacked a check. The `billing:update` check now runs outside the per-item loop. | T011, T012, T014 |
| 12. Usage-configuration upsert | `contractLineServiceConfigurationActions.ts` still checked `billing:create` before an existing-configuration read. The usage, hourly, bucket and user-type-rate writes classify their persisted target under the line lock and enforce the applicable grant in that transaction. | T005 |
| 13. Contract collection | `ApiContractLineController.ts:497` still lacked a guard. The collection requires `billing:read`. | T011, T014 |
| 14. REST create and sibling mutations | `ApiContractLineController.ts:236`, 259, 283, 550 and 577 authenticated requests without the operation's billing grant. They now declare the grant with the handler. | T011, T014 |
| 15. Controller-wide gap | The same controller mixed unauthorised factories with checks on selected contracts, templates and assignments. All 59 primary operations and aliases now reach the shared guard. The route contract covers 31 current route files. | T011–T014 |
| 16. Document-template save and activation | `documentTemplateActions.ts:141` and the list, default, clear, delete and preview actions checked the generic billing grant. The family now uses MSP `billing_settings` and retains preview-specific sales-order checks. | T010 |
| 17. Acting service principal | The existing controller helper already called `hasApiContextPermission` at baseline `ApiContractLineController.ts:591–601`. `ApiAssetAuditController.ts:52–61` was also already migrated. The new billing wrapper extends intersection to every factory. `ApiAssetCustodyController.ts:99`, `ApiDocumentController.ts:51`, and RMM `sync/route.ts:42` and `device-sync/route.ts:50` still checked the effective user only and now use the same context-aware helper. | T013, T018 |

### Ownership and compatibility

- Live lines and template lines can share an ID after a snapshot. Standalone service actions keep template-first selection. Live editors and configuration-ID writes use the live namespace. A standalone live line can have a null contract ID until attachment. The line row still has a tenant and is locked. A line attached to a contract or template also locks that owner.
- The materialized live bucket overlay is a bucket-pool membership row. The configuration-only action uses that row for the upsert decision. On creation it preserves the quantity and rate of any existing service membership. The full line editor and standalone membership tools retain their separate membership rule, which also considers whether a membership or base configuration would be created.
- The template fixed-config editor and the live line fixed-config setter remain line authoring operations under their existing `billing:update` requirement. REST fixed-config upsert uses `billing:create` as specified.
- Contract reports retain an independently enforced catalog policy. Baseline `packages/reporting/src/catalog/assertReportAccess.ts:95–116` limits reporting to internal users and separately checks product, tier and catalog grants. Eligible internal MSP report viewers retain access. Service principals can use MSP billing capabilities where the existing feature policy allows them.
- F030 reviewed all twelve named sibling action files. The explicit usage measurement editor also uses the shared boundary because it writes the same service configuration. Transaction helpers for bucket overlay writes, bucket pool writes and hour-block purchase invoices moved out of server-action modules. The mapping snapshot helper moved to a server-side library so existing transactional callers can still invoke it. The wizard uses the existing repository snapshot helper. These helpers take a trusted caller's transaction.
- The client-portal import test checks protected action modules and symbols across the CE, EE and package portal trees. The similarly named `getContractLines` in `packages/clients/src/lib/billingHelpers.ts:53,321–328` comes from the clients repository. No guarded action acquired a client-portal substitute.
- Document templates now require `billing_settings:read` to list or preview, `billing_settings:update` to save or change defaults, and `billing_settings:delete` to delete. Custom roles that previously relied on equivalent `billing` grants need the corresponding settings grant. The existing catalog supplies the default MSP roles. Existing-document previews also require `sales_order:read`.

### Test coverage

| Requirement | Verification suite |
|---|---|
| T001 | `contractAuthorization.test.ts` exercises missing, client and mismatched principals, the bypass, internal/service success and the permission error adapter. |
| T002 | `contractActionsMspAuthorization.integration.test.ts` verifies client denial against another client's contract, unchanged line and configuration counts, and MSP creation. |
| T003 | `contractLineServiceMembershipAuthz.integration.test.ts` exercises live and template owner resolution, cross-tenant and missing IDs, client refusal and existing lock concurrency regressions. |
| T004 | The membership authorization integration suite snapshots line, membership, rate-tier and fixed-configuration rows around denied calls and verifies an update-only writer. Separate mixed-state cases snapshot an existing hourly price and check standalone and batch adds, including rollback of an earlier addition in the batch. |
| T005 | The membership authorization integration suite exercises both permission directions for usage, hourly, bucket and hourly user-type-rate rows. Usage snapshots include tiers and measurement mode. |
| T006 | The MSP contract action integration suite exercises portal Admin/Finance-style grants and an MSP service reader. |
| T007 | The MSP contract action integration suite snapshots cadence settings, cycles and periods around portal attempts and verifies a successful MSP cadence change. |
| T008 | The MSP contract action integration suite checks all five reports for portal denial and eligible MSP access. |
| T009 | `costRateActions.test.ts` checks all four operations, internal-user fixtures and absence of model calls on client refusal. |
| T010 | The MSP contract action integration suite checks every document-template action, default and custom-role permission combinations, unchanged template and assignment state, and successful MSP access. Document preview unit suites retain the sales-order checks. |
| T011 | `apiBillingContractLineAuthorization.test.ts` exercises denial and success on all 59 controller factories and aliases and all 54 HTTP method exports in 31 route modules. Successful calls use valid inputs, the mapped grant and an asserted service call and response status. The MSP contract action integration suite checks persisted state after representative denied billing requests. |
| T012 | The REST authorization suite calls the real bulk route exports with both HTTP methods. The original `apiContractLineBulkBody.test.ts` retains positive body and query coverage. |
| T013 | The REST authorization suite runs each operation as an authorized effective user via a restricted service principal. Each factory also succeeds when both identities hold the mapped grant. |
| T014 | The REST authorization suite checks each operation factory against its permission fixture and verifies route wiring. The controller catalog contract checks declarations against seeded MSP grants. |
| T015 | `billingMspActionBoundary.contract.test.ts` follows exported actions and aliases to the shared MSP guards or transactional authorizers. The repository S20 permission contract still runs over the wider tree. |
| T016 | The MSP contract action integration suite covers denied preset reads/copies and a successful create-only MSP copy. |
| T017 | The MSP action boundary contract checks portal imports. Focused billing regressions use tenant-matched internal fixtures. The existing contract-line route integration suite seeds an internal user and MSP billing grants so its response and database assertions run through RBAC. |
| T018 | `apiBillingSiblingPrincipalIntersection.test.ts` executes all five named handlers with a restricted acting principal and verifies success when permitted. |

The HTTP tests supply verified key context at the authentication boundary and exercise route/controller RBAC with the real context-intersection helper. The database tests run with an isolated migrated PostgreSQL database. They do not require an HTTP server or a live integration provider.

### Executed checks

- CE PostgreSQL integration via `cd server && ../node_modules/.bin/vitest run --coverage.enabled=false --project node --no-file-parallelism contractActionsMspAuthorization contractLineServiceMembershipAuthz contractLineServiceConfigurationIdentity`. 78 passed. The template bucket round-trip ran separately after the snapshot helper moved to its library and passed.
- PostgreSQL opt-in lane via `vitest run --config vitest.workspace-db.config.ts contractLineSaveAction.authz.db prepaidBlockConfigActions.db prepaidBlockWizardSubmission.db quickAddContractSave.db` from `server/`. Both `CONTRACT_LINE_SAVE_DB_TESTS=1` and `HOUR_BLOCK_DB_TESTS=1` used the isolated migrated test database and the workspace PostgreSQL port. 51 passed. A separate run with `HOUR_BLOCK_DB_TESTS=1` selected `prepaidBlockTemplateClone.db` and passed all 11.
- Server unit and contract lane via `SKIP_DB_TESTS=1 vitest run --coverage.enabled=false --project node --no-file-parallelism apiBillingContractLineAuthorization apiBillingSiblingPrincipalIntersection apiContractLineBulkBody apiAssetAuditController costRateActions contractWizardResume.clientOwnedDraft controllerPermissionCatalog.contract permissionCoverage.contract` from `server/`. 152 passed across eight files, including requests against all 31 billing route modules. The separate PostgreSQL lane executed the DB tests.
- Focused billing lane via `npm test -w @alga-psa/billing -- --maxWorkers=2 billingMspActionBoundary contractAuthorization authorizeMembershipWrite contractPricingScheduleActions contractAssociation.clientCadence contractLineAction.protectedHistory contractLineUpdate.clientCadenceFrequency contractLinePresetCadenceOwner contractLinePresetCopy.semiannualBoundary contractLineServiceActions.templateNonFixed contractLineServiceMembershipActions contractLineClientScope contractLineMappingDetailedProjection upsertBucketConfiguration.successContract documentTemplateActions draftContractForResume templateCadenceOwnerRoundTrip hourBlockManualExpire hourBlockInvoiceDate rateReview bucketPool prepaidBlock`. 334 passed across 34 files. An earlier whole-package run began before fixture updates and was interrupted in favor of this scoped rerun.
- `npm run build -w @alga-psa/billing` passed. `npm run typecheck -w @alga-psa/billing` passed the source and tooling checks. Server `npm run typecheck -w server` passed with `NODE_OPTIONS=--max-old-space-size=14000` after the 6500 MiB run exhausted its heap.
- Server `npm run build -w server` with a 6500 MiB heap reached production compilation and exhausted the Webpack worker heap. Host `npm run build:turbo -w server` failed on the owner-only `secrets/tenants` directory while Turbopack expanded a reference in `packages/jobs/src/lib/migrations/conversionWorker.ts`. The module matches the baseline revision and the build user cannot read that directory. The isolated retry uses a private mount namespace with an empty tmpfs at that path.
- The isolated Turbopack retry exited 0. It compiled in 6.3 minutes, generated 78 static pages, and wrote the production build ID and app route manifest. The private mount left the host secret directory's ownership and mode intact. Next skipped its built-in type validation per the repository config. The separate server typecheck passed.
- Final coverage-only reruns after tightening the contracts passed all 105 controller/route tests and all 26 action-coverage and bucket-pool tests selected by their respective filters.
- The workspace's live board service healed the application after local stops. The board service was suspended on this card, the app container was stopped, and the final Seattle readiness probe received connection refusal. Verification used direct runners throughout.

### Recovery verification for plan revision 1

- Compared the five committed files in `35a2d113000278716fbf6f0bb37291fd465c82f6` with `pl-5fa33ccf@1`. The PRD and 17 source findings match byte for byte. All 34 feature records and 18 test records match apart from completion flags. The scratchpad retains the attached text and adds the dispositions and evidence above.
- Reran the focused billing and server lanes above on the saved application code. Billing passed 334 tests and the REST and contract lane passed 152. The four PostgreSQL integration suites, including `templateBucketPoolRoundTrip`, passed 79. The five opt-in suites, including `prepaidBlockTemplateClone.db`, passed 62. The PostgreSQL runs used disposable databases through the workspace PostgreSQL port `5432`.
- The existing `contractLineService.routes.integration.test.ts` supplied a user ID without a loaded user and failed eight route tests at the new permission boundary. Its fixture now seeds a tenant-matched internal user with MSP billing read, create and update grants. All nine original route tests and both `client-owned-contracts-resource-semantics` checks passed through the direct server runner. The route tests exercise real RBAC and preserve their existing response and database assertions.
- The `middleware.apiKeyAuth` and `apiContextPermission` suites passed all 35 tests through the same server runner with `SKIP_DB_TESTS=1`. The route coverage uses injected verified key context, and the middleware suite exercises API-key authentication separately.
- Reran the billing build and both billing typechecks. The default-heap billing typecheck exhausted its heap and the retry passed with `NODE_OPTIONS=--max-old-space-size=10000`. Server typecheck passed with `NODE_OPTIONS=--max-old-space-size=14000`. The retained isolated Turbopack build has a production build ID and app route manifest. Its bundle includes the final prepaid-block error mapping. The recovery change only affects a test fixture and this scratchpad, so the production build still applies.
- The workspace source reconciliation timer restarted the app independently of the suspended board service. Stopped the timer and the app container for offline verification.

### Review follow-up verification

- A configuration-only hourly upsert can leave a price in place before a service is attached. The membership guard now requires `billing:create` for missing rows and `billing:update` for existing rows it rewrites. Both grants are checked under the line lock before attaching and repricing a configured service.
- The new standalone and batch cases in `contractLineServiceMembershipAuthz.integration.test.ts` failed against the membership module at `06f83372deb15ea8effc6737d4a33acd341d4e79`. The old guard let create-only callers complete both actions. The corrected cases verify both partial-grant denials, unchanged stored rates and membership, rollback of an earlier batch addition, and successful attachment and repricing with both grants.
- The direct server runner passed 90 tests across `contractLineServiceMembershipAuthz`, `contractActionsMspAuthorization`, `contractLineServiceConfigurationIdentity`, `templateBucketPoolRoundTrip` and `contractLineService.routes` on isolated PostgreSQL. The five opt-in contract-save and prepaid suites passed all 62 tests with the same flags as the recovery run.
- The server runner with `SKIP_DB_TESTS=1` passed 170 tests across `apiBillingContractLineAuthorization`, `apiBillingSiblingPrincipalIntersection`, `apiContractLineBulkBody` and `controllerPermissionCatalog.contract`. The main REST suite accounts for 154 of those tests. Each factory gets owner-only and acting-principal success checks. Every exported route method gets a success check with an authorized acting principal and retains the restricted-key denial check.
- `npm test -w @alga-psa/billing -- --maxWorkers=2 billingMspActionBoundary contractAuthorization authorizeMembershipWrite contractLineServiceMembershipActions contractLineServiceActions.templateNonFixed contractLineClientScope upsertBucketConfiguration.successContract bucketPool prepaidBlock contractLinePresetCopy.semiannualBoundary` passed 131 tests.
- The billing build and the billing source, billing tooling and server typechecks passed. The billing typechecks used a 10000 MiB heap and the server typecheck used a 14000 MiB heap.
- The isolated production Turbopack rebuild passed with a private tmpfs over the tenant secrets path and four build workers. It compiled in 7.8 minutes, generated all 78 static pages and wrote the build ID and app route manifest. The host secret permissions and ownership stayed intact. Port `3000` remained closed throughout verification.

### Fixed-configuration authorization repair

The REST fixed-configuration PUT requires `billing:update`. `ContractLineService.upsertFixedPlanConfig` requires an existing Fixed line, and `ContractLineFixedConfig.upsert` updates its `contract_lines` row. This supersedes the create mapping recorded in the initial implementation. The alias and exported route delegate to the same guarded operation.

`contractLineService.routes.integration.test.ts` runs six cases for each of the two controller names and the exported PUT. The request fixture supplies verified API-key context. The database holds the effective user, role assignments and principal grants. The CE fixture supplies the acting principal's EE service user type at lookup. The real context intersection and line write run on isolated PostgreSQL.

| Caller | Response | Stored base rate, proration and alignment |
| --- | --- | --- |
| Create-only owner | 403 | 12500, false, start |
| Update-only owner | 200 | 17000, true, prorated |
| Effective user has update, principal has create | 403 | 12500, false, start |
| Effective user has create, principal has update | 403 | 12500, false, start |
| Both identities have update | 200 | 17000, true, prorated |
| Owner without billing grants | 403 | 12500, false, start |

The original mapping failed 9 of the 18 cases. It returned 200 to the create-only owner and 403 to the update-only and jointly authorized callers through all three entry points. The repaired mapping passed all 18 cases.

### Findings and review checks for the repair

The numbered findings below follow the original order in `source-findings.md`. The portal matrix is `billingPortalDenialMatrix.integration.test.ts`. It names each tested export and runs it against tenant-matched client Admin and Finance roles. The Admin role has client billing read, create and update. The Finance role has client billing read. Both identities belong to the fixture client. The suite uses actual action exports and database-backed RBAC. Write cases compare entire tenant-scoped rows, including existing relationships and defaults, around each denied call.

| # | Finding | Regression evidence to inspect |
| --- | --- | --- |
| 1 | Custom contract-line creation | Portal matrix `createCustomContractLine`; `contractActionsMspAuthorization.integration.test.ts` case “protects custom line creation and presets before any rows are written” also verifies a create-only MSP can create and copy lines. |
| 2 | Service-level rates | Portal matrix `updateContractLineService`; `contractLineServiceMembershipAuthz.integration.test.ts` also exercises line ownership, membership updates, template and live rate storage, and rollback. |
| 3 | Tenant-wide contract line enumeration | Portal matrix `getContractLines`, `getContractLineById` and fixed-config and association readers; “blocks portal users from reading lines and all five tenant-wide reports” in the MSP action suite verifies an MSP service reader. |
| 4 | Portal caller changing a line rate | Portal matrix `updateContractLine` with persisted custom-rate snapshot and “lets an update-only MSP save fixed configuration and a labor cost rate”; the membership integration suite preserves the MSP update-only line control. Prepare Human Review should demonstrate this against the repaired revision. |
| 5 | Billing cycle update | Portal matrix `updateBillingCycle` and all cycle and invoice operations; the MSP action suite's “keeps the client billing calendar and recurring periods intact on a portal denial” verifies a successful MSP cadence update. |
| 6 | Contract revenue disclosure | Portal matrix `getContractRevenueReport` and four sibling reports; the MSP action suite verifies eligible internal access through the existing catalog checks. |
| 7 | Employee cost-rate disclosure | Portal matrix `listCostRates` checks the refusal and verifies a read-only MSP can see the seeded internal employee and rate history. `costRateActions.test.ts` retains the no-model-call checks. |
| 8 | Employee cost-rate writes | Portal matrix `upsertCostRate`, `deleteCostRate` and `checkCostRateWorkedTimeImpact` checks the existing refusal contracts and snapshots the seeded rate for both writes. |
| 9 | REST service update | `apiBillingContractLineAuthorization.test.ts` cases for `updatePlanService`, its alias and service PUT route; the restricted-context MSP action suite checks unchanged services and configurations. |
| 10 | REST bulk delete | REST authorization cases for `bulkDeletePlans`, its alias and both bulk route methods; the restricted-context MSP action suite snapshots affected lines. |
| 11 | REST bulk service removal | REST authorization cases for `bulkRemoveServicesFromPlan`, its alias and both bulk route methods; the restricted-context MSP action suite snapshots memberships. `apiContractLineBulkBody.test.ts` covers positive body and query handling. |
| 12 | Configuration create versus update | Portal matrix for usage, hourly, bucket and user-type rates; the membership integration suite checks both grant directions and a rolled-back earlier batch addition when a mixed-state operation lacks update. |
| 13 | REST contract collection | REST authorization cases for `listContracts` and the exported contract collection GET. |
| 14 | REST line create and sibling mutations | REST authorization cases for CRUD, activation, assignment, copy and template operations. The route integration suite verifies stored authorized changes, and the MSP action suite verifies representative denial snapshots. |
| 15 | REST controller-wide boundary | REST authorization factory and route completeness cases cover 59 factories and aliases and 54 method exports in 31 modules. The 18 fixed-config persistence cases verify the corrected permission with real RBAC and the real service. |
| 16 | Document template save and activation | Portal matrix for all seven template actions with seeded tenant default and client override. The MSP action suite verifies an MSP role with generic billing grants is denied and a role with billing settings can read. Document preview suites exercise the sales-order grant. See [release notes](RELEASE_NOTES.md). |
| 17 | Acting principal intersection | REST authorization cases run effective-user, acting-principal and jointly granted variants. The fixed-config regression checks both directions on stored data. `apiBillingSiblingPrincipalIntersection.test.ts` exercises the five sibling handlers. The pre-existing contract helper and asset-audit checks are pinned in the original evidence above. |

Send the repaired revision to human review. For the current HTML guide, prioritize the fixed-config PUT and the portal database matrix. Use an MSP update-only key and a create-only key against the same initial fixed line and check the response and stored values after each call. Show the two one-sided delegation refusals, plus the successful delegated case. For finding 4, verify a line rate edit saves and survives reload for a permitted MSP, then verify an owning client Admin cannot change the same rate. Include billing cycle settings, template defaults and the applicable sales-order preview grant in the review. The prior guide and recording under `/home/alga/review/790e7a35-5daf-44ff-aae4-1a9daa22428e` show the earlier revision. This round uses in-process action and route execution. Live login, browser workflows and end-to-end key issuance remain for Prepare Human Review.

### Repeat the offline checks

Run the server Vitest commands from `server/`. For the database lane, use a disposable name beginning with `test_billing_repair_` in `TEST_DB_NAME`, `DB_NAME_SERVER` and `DB_NAME`. Point `DB_HOST` at `127.0.0.1` and `DB_PORT` and `TEST_DB_PORT` at `5432`. Use the workspace PostgreSQL admin and app credentials from the local secret files. The harness clones or migrates its isolated schema. For the separate opt-in lane, point both `CONTRACT_LINE_SAVE_DB_*` and `HOUR_BLOCK_DB_*` connection settings at a migrated disposable database and set `CONTRACT_LINE_SAVE_DB_TESTS=1 HOUR_BLOCK_DB_TESTS=1`.

```sh
../node_modules/.bin/vitest run --coverage.enabled=false --project node --no-file-parallelism contractLineService.routes -t 'authorization and persistence'
../node_modules/.bin/vitest run --coverage.enabled=false --project node --no-file-parallelism billingPortalDenialMatrix contractActionsMspAuthorization contractLineServiceMembershipAuthz contractLineServiceConfigurationIdentity templateBucketPoolRoundTrip contractLineService.routes bucketPoolActions.integration bucketUsageReport.integration client-owned-contracts-resource-semantics
../node_modules/.bin/vitest run --config vitest.workspace-db.config.ts contractLineSaveAction.authz.db contractLineSave.db prepaidBlockConfigActions.db prepaidBlockWizardSubmission.db quickAddContractSave.db prepaidBlockTemplateClone.db
SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run --coverage.enabled=false --project node --no-file-parallelism apiBillingContractLineAuthorization apiBillingSiblingPrincipalIntersection apiContractLineBulkBody apiAssetAuditController costRateActions contractWizardResume.clientOwnedDraft controllerPermissionCatalog.contract permissionCoverage.contract middleware.apiKeyAuth apiContextPermission
```

Run the package suite and build checks from the repo root.

```sh
npm test -w @alga-psa/billing -- --maxWorkers=2 billingMspActionBoundary contractAuthorization authorizeMembershipWrite contractPricingScheduleActions contractAssociation.clientCadence contractLineAction.protectedHistory contractLineUpdate.clientCadenceFrequency contractLinePresetCadenceOwner contractLinePresetCopy.semiannualBoundary contractLineServiceActions.templateNonFixed contractLineServiceMembershipActions contractLineClientScope contractLineMappingDetailedProjection upsertBucketConfiguration.successContract documentTemplateActions draftContractForResume templateCadenceOwnerRoundTrip hourBlockManualExpire hourBlockInvoiceDate rateReview bucketPool prepaidBlock
npm run build -w @alga-psa/billing
NODE_OPTIONS=--max-old-space-size=10000 npm run typecheck -w @alga-psa/billing
NODE_OPTIONS=--max-old-space-size=14000 npm run typecheck -w server
NEXT_DIST_DIR=.next-billing-repair NEXT_BUILD_CPUS=4 NODE_OPTIONS=--max-old-space-size=10000 NEXT_TELEMETRY_DISABLED=1 npm run build:turbo -w server
git diff --check
git diff --cached --check
```

Run the Turbopack command as the workspace user inside a private mount namespace with an empty tmpfs mounted over `/home/alga/alga-psa/secrets/tenants`. The namespace isolates build-time file discovery from the owner-only secrets path. The production output directory is separate from the workspace supervisor's build store.

### Repair verification results

| Lane | Result |
| --- | --- |
| Fixed-config focused PostgreSQL run | Original mapping produced 9 failures and 9 passes. Repaired mapping passed all 18. The name filter skipped the 9 pre-existing route tests in each focused run. All 27 passed in the full integration lane. |
| Affected integration and resource contracts | 421 passed across 9 files, zero skipped. The portal matrix accounts for 304 tests, including both portal roles against 68 read and 82 write exports. It matches the exports of all 21 guarded families, including aliases. The other suites include ownership, configuration identity, membership, bucket pools, reports and the actual route handlers. |
| Opt-in PostgreSQL | 70 passed across 6 files, zero skipped. The initial run had 62 passes and 8 failures in `contractLineSave.db.test.ts`, whose auth scaffold omitted tenant and user type. The fixture now supplies a tenant-matched internal user. All original atomic-save and rollback assertions passed on retry. |
| REST authorization, middleware and contracts | 236 passed across 10 files, zero skipped in the selected lane. Includes all 59 controller factories and aliases, 54 HTTP exports, and the five sibling principal-intersection handlers. |
| Focused billing actions and contracts | 334 passed across 34 files, zero skipped. Includes the source-level guard and portal import contracts, bypass assertions, and document-template preview tests. |
| Billing package build and typecheck | Passed both tsup build stages and the source and tooling typechecks at a 10000 MiB Node heap. |
| Server typecheck | Passed at a 14000 MiB Node heap. The first server and billing typecheck attempts were stopped while the production build held most available memory. The recorded results are from fresh runs. |
| Isolated server production build | Turbopack exited 0, compiled in 7.7 minutes, generated 78 static pages, and wrote the production build ID and route manifests. Next skipped its inline type validation per repository config. Warnings covered dynamic filesystem tracing and the middleware convention. |

The full lanes account for 1,061 passing tests. The smaller focused runs overlap the full lanes. The first fixed-config attempt recorded 3 passes, 15 failures and 9 filtered cases. Nine of those failures were from the CE user-type fixture rejecting service rows. The corrected baseline run in the table isolates the permission regression. During portal fixture construction, two runs skipped all cases at setup due to an invalid template status column and an incomplete invoice-period linkage. A separate run passed 294 cases and exposed eight cost-rate refusal shape mismatches in the new assertions and two rate-tier timestamp errors in the MSP controls. The final portal run includes the corrected assertions and populated invoice linkage.

The portal suite initially exposed a service-rate-tier success-path schema mismatch on PostgreSQL timestamps. The tier model reached by an authorized caller expects string timestamps and receives `Date` values in this runner. The matrix verifies portal denial and unchanged stored tiers. The update-only controls demonstrate successful fixed configuration and labor cost-rate saves.

The server was already serving readiness HTTP 200 when the repair started, and the board reported the dev-server live on readback. The container's start time remained `2026-12-28T02:50:30Z` and the workspace source timer remained inactive. This work did not change the application, timer, or board service state. The prior review guide and recording were left in place.

### Transactional billing authorization and review evidence

The configuration update and delete actions read the persisted configuration owner, authorize the live line on the write transaction, then recheck the configuration and its owner under lock. Rate reclassification and reset use the same live-line authorizer with `billing:update` after the eligibility checks. Transactional permission errors return the existing action refusal. A refusal on a later reclassification decision rolls back the earlier updates.

The new cases in `server/src/test/integration/billing/billingPortalDenialMatrix.integration.test.ts` use a migrated PostgreSQL database and tenant-matched MSPs with real billing grants. The test removes the actor's role within the write transaction before the targeted RBAC lookup. It verifies the successful initial check, the exact connection and owning line passed to the shared authorizer, and the transaction's refusal. Full row snapshots cover dependent prices and rate metadata. After rollback, the same role still holds the grant and the action succeeds.

| Action | Authorized PostgreSQL result |
| --- | --- |
| `updateConfiguration` | The existing usage configuration and tier keep their 12347 baseline. The dated pricing revision contains configuration rate 22000, usage base rate 22500 and the open-ended tier from quantity 1 at 22750. |
| `deleteConfiguration` | The targeted usage configuration, usage pricing and dependent tier are removed. The neighboring configuration on that line survives. |
| `applyRateReclassification` | Two lines become inherited with null custom rates and unchanged member snapshots. The refusal control observes the first line's inherited state inside the transaction and verifies that both lines return to their original state after the second line's denial. |
| `resetContractLineRateToStandard` | The line custom rate and the bundle member's rate and basis clear. Both provenances become inherited. The per-unit member's 8200 rate and other fields stay intact. |

Finding 4 now exercises the same exported `updateContractLine` action for both actors against an editable line owned by the fixture client. Direct PostgreSQL readback in minor units was **12347 initially, 18765 after the update-only MSP save, and 18765 after the owning client Admin attempted 23456 and received a permission refusal**. The Admin holds the actual client-scoped billing update permission.

The tier read control reproduced `expected string, received Date` for both timestamp columns with the model at `cd5688e2e1470246195020268a938618b90fae87`. The underlying table uses PostgreSQL timestamps and the production driver also parses timestamp OIDs 1114 and 1184 as `Date`. The tier model now normalizes validated dates to ISO strings at the row boundary. It uses the same numeric rate projection for creation and replacement as for reads and updates. The tier input schema and driver parsers retain their existing contracts.

| MSP tier control | Returned and persisted result |
| --- | --- |
| Read list and by ID | Seeded tier, quantity 1 and above, rate 12347 |
| Create | New ID, quantities 1–9 at 123.45 |
| Update | Same ID and creation timestamp, quantities 2–10 at 234.56 |
| Replace | Two new IDs, quantities 1–10 at 110.25 and 11 and above at 99.50. The old ID is absent. |
| Delete one and delete all for the service | One replacement tier survives the single delete. The bulk delete leaves zero tiers on the target service. The seeded tier for the other service survives. |

The comparisons verify that returned timestamps equal the stored PostgreSQL instants in ISO form. The complete portal matrix still requires the established permission refusals and unchanged rows for the restricted tier calls.

For the regression comparison, a private mount namespace bound the two original action modules from `git show cd5688e2e1:<path>` over their checkout paths. The repaired tests ran against a disposable database in that namespace. All four failed at the missing permission refusal with the original modules. The separate baseline tier read had one failure at timestamp validation. Both comparisons used the same migrated schema as the positive controls.

The first broad integration run passed 428 cases and failed the existing cadence snapshot comparison. Its PostgreSQL diff contained 1104 changed lines on each side and zero unmatched lines after ignoring order. The fixture now orders each snapshot by its primary key and still compares every stored field. A baseline rerun under production-build load timed out in the restricted-key case. All 26 cases passed in the subsequent baseline retry with a 60-second test timeout. A repair rerun under build load hit the 20-second case timeout in the cadence test. The final lane uses the direct runner with `--testTimeout=60000` and the same assertions.

The broader integration invocation above also selects `contractServicesPerSeatRateReview`. The billing package invocation additionally selects `classifyLineRateProvenance` and `resolveFixedLineRate`. The isolated PostgreSQL databases used the `test_billing_repair_` prefix and the workspace loopback PostgreSQL service. The application was already running before this assignment. Verification used offline runners and left the app containers, supervisor, timers and board power settings alone.

| Fresh verification | Result |
| --- | --- |
| Focused PostgreSQL repair controls | 7 passed, 0 failed, 304 filtered. The original action modules failed all 4 transactional controls with 307 filtered. The original tier read failed with 304 filtered. Early fixture runs corrected the update action's boolean result expectation and verified the dated price revision instead of looking for in-place repricing. |
| PostgreSQL integration and resource contracts | 429 passed across 10 files, 0 failed or skipped. Includes 311 portal matrix cases, 27 route cases and the mixed-unit reset integration. |
| REST authorization, delegated principals, aliases and middleware | 236 passed across 10 files, 0 failed or skipped. |
| Billing action boundaries, portal imports and pricing regressions | 368 passed across 36 files, 0 failed or skipped. |
| Opt-in contract-save and prepaid PostgreSQL | 70 passed across 6 files, 0 failed or skipped. |
| Billing package build and typechecks | Both tsup stages passed. Source and tooling typechecks passed with a 10000 MiB Node heap. |
| Server typecheck | Passed with a 14000 MiB Node heap. |
| Isolated server production build | Exit 0 after compiling in 7.7 minutes and generating 78 static pages. Verified the build ID and app paths manifest. The private tenant-secret mount preserved host permissions. Build output was moved outside the checkout and supervisor store. |

The four full test lanes total 1,103 passes. Focused runs overlap those lanes. All 34 feature records and 18 test records retain their completed status and the 17 original findings are intact.

The review guide at `http://100.114.91.64:3211/` leads with the transactional refusals, finding 4's exact line-rate readback and the authorized tier results. The guide points to `node ~/.alga-xo/scripts/ensure-test-login.mjs ~/alga-psa` for local QA setup. Historic screenshots and captions carry their earlier revision labels. The original videos were moved out of the served directory after their metadata and sampled frames were inspected. Prepare Human Review should verify the deployed revision, capture authenticated live cases with a disposable review fixture and inspect the entire capture before any republication. The offline results apply to the repaired source and no live workflow was exercised in this round.

### Bucket overlay authorization repair

`upsertBucketOverlay` and `saveContractLineEdit` use `upsertBucketOverlayInTransaction`. It now delegates to `authorizeConfigurationUpsert` in live-line mode. The shared authorizer validates the tenant-matched MSP, locks the owning line and checks client scope before reading the bucket membership for the tenant, line and service. The pool membership determines whether the overlay needs `billing:create` or `billing:update`.

Creating an overlay also writes service membership. The create grant covers a new member. Merging quantity and custom rate into an existing member requires update as well. Editing a single-member pool changes its totals and options, so it needs only update even when the base configuration is absent. The full editor retains its save-level permissions and rolls back earlier changes when an overlay is refused. The separate configuration action uses the same overlay lookup and keeps its insert-only membership behavior. Shared-pool refusal, prepaid-block restrictions and deletion still use their existing paths.

Review the PostgreSQL matrix in `packages/billing/src/actions/__tests__/contractLineSaveAction.authz.db.test.ts` first. Both actions run against two independently seeded states. The first has service membership and base configuration with no overlay. The second has service membership and an overlay with no base configuration. The tests compare complete tenant-scoped snapshots on refusals and read back 120 minutes and an overage rate of 7500 on success. They verify the pool identity and member link and check the full editor's preceding invoice description update. Additional cases exercise standalone membership insertion and merge permissions and the configuration action's preservation of membership values. The fixture supplies the actor and grants at the auth boundary and runs the real write transactions on PostgreSQL.

Against baseline `f7c691f98dc50878279308bbfae17dad0fa924de`, the focused run had 5 failures, 5 passes and 7 filtered cases. Both update-only callers wrote an absent overlay, and the full editor committed the preceding invoice description. Both rejected an update-only edit of an existing overlay with a `billing:create` refusal. The fifth failure was the standalone blanket update check denying a create-only insert of a new overlay and member. The initial baseline run had 8 failures, 2 passes and 7 filtered cases. The additional three failures came from comparing PostgreSQL numeric strings to JavaScript numbers. The clean baseline run uses the stored representation. The existing repeat-save cases now exercise updates to actual overlays, including a repeat save of an overlay created by the editor without a base configuration.

| Offline verification | Files | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: | ---: |
| Authorization, membership, configuration identity, routes, pools, reports and repeat-save PostgreSQL integration | 11 | 434 | 0 | 0 |
| Opt-in contract-save and prepaid PostgreSQL | 6 | 81 | 0 | 0 |
| REST authorization, aliases, middleware and principal intersection | 10 | 236 | 0 | 0 |
| Billing action boundaries, pricing, bucket pools and prepaid regressions | 37 | 369 | 0 | 0 |
| Bucket usage overlay and wizard pool submission PostgreSQL | 2 | 4 | 0 | 0 |

The five final lanes passed 1,124 tests. The first repaired opt-in run passed 74 tests and failed 6 assertions because the shared denial message omitted the grant name. The first billing package run passed 367 tests and failed 1 static boundary assertion because its list of recognized guards did not include the shared overlay writer. Neither run skipped a test. The overlay refusal now identifies the needed grant in the existing permission-error shape. The static contract recognizes the guarded writer, which the PostgreSQL tests exercise directly.

The integration selection extends the prior command with `contractServicesPerSeatRateReview` and `contractLineRepeatSaveNoOpAndConflicts`. The billing package selection also includes `classifyLineRateProvenance`, `resolveFixedLineRate` and `templateWizardBucketOverlay`. The additional PostgreSQL run selects `bucketUsageOverlayIntegration` and `wizardBucketPoolSubmission`. The opt-in run used `CONTRACT_LINE_SAVE_DB_TESTS=1` and `HOUR_BLOCK_DB_TESTS=1`. Each PostgreSQL lane used a dedicated migrated `test_billing_repair_overlay_*` database on the workspace loopback PostgreSQL service. The test runners did not start the application server or use its database.

Both billing package build stages passed. Billing source and tooling typechecks passed with a 10,000 MiB Node heap. The server typecheck passed with a 14,000 MiB heap.

The isolated production build passed on retry with `npm run build:turbo -w server`, two build workers, two Rayon threads, an 8,000 MiB Node heap and a private copy of the previous Turbopack cache. The four-worker attempt exited 137 after the kernel ran out of memory and killed the build process. The retry compiled in 9.9 minutes, generated 78 static pages and exited 0. The build reported 19 Turbopack warnings and the middleware convention warning. The separate typecheck covered type validation. The build ID, route manifest and app paths manifest were present. Build-time tenant secret discovery was isolated in a private mount namespace, and the output was moved outside the checkout and supervisor store.

## Merge of main and contract-line REST guard settlement

Merged `origin/main` at `5e22fa1bbb` with an ordinary merge commit, `8f873a90ad`. Follow-up repairs are in `add4771bef`. All lane results below ran on `add4771bef` unless noted. This record is a later docs-only commit.

Before the push, main had moved to `f89f535078`. A trial merge of `add4771bef` with it was clean, so it was not merged and the lanes were not rerun against it. That range changes `readCoveragePinned.ts` and `packages/authorization/src/recordProjection.ts`.

### Conflict resolutions

- `ApiContractLineController.ts`: kept the `guarded` wrapper as the only guard and dropped main's inline checks. Ported main's unassign UUID and query validation, `discard_unbilled_periods`, the 204 response, the reworked usage metrics and the preset-backed `createFromTemplate`.
- `hourBlockActions.ts` and `hourBlockPurchaseInvoice.ts`: took main's import order.
- `contractLineService.routes.integration.test.ts`: kept the seeded-grant context. Removed main's always-true `hasApiContextPermission` mock and the duplicate `getConnection` mock.
- `controllerPermissionCatalog.contract.test.ts`: kept the branch version.
- `coverageDefinitions.ts`: kept both gates, `mspBillingPermissionError` and `catalogCostPolicyForUser`.
- `knownCommercialReads.ts`: kept the branch's four pin removals.

### Permission decisions

The plan's map wins over main for four operations:

| Operation | Main | Now |
| --- | --- | --- |
| `addServiceToPlan` | `billing:update` | `billing:create` |
| `bulkAddServicesToPlan` | `billing:update` | `billing:create` |
| `removeServiceFromPlan` | `billing:update` | `billing:delete` |
| `unassignPlanFromClient` | `billing:delete` | `billing:update` |

`bulkRemove` and `upsertFixedPlanConfig` stay `billing:update`. Unassign can discard unbilled fees through `discard_unbilled_periods`, and under this map it needs only `billing:update`. Tests, OpenAPI route text, the API changelog and the generated artifacts match.

### Repairs after the merge

- The branch had widened the `E2E_AUTH_BYPASS` shortcut to template price-set actions and template amount saves. Main's `createContractFromTemplate` and `contractTemplateWizardCurrency` tests caught it. `hasMspBillingPermission` now checks the grant unless the caller passes `allowE2EBypass`. Callers that bypassed on main opt in.
- Test fixtures gained tenant-matched internal actors and the grants the guards require. Assertions are unchanged. `apiBillingContractLineAuthorization` now sends the `contract_id` main requires. `labelsFixtures.ts` grants `billing_settings:update`, which the branch requires for document template defaults, including main's label templates.
- Two source-contract tests now read the moved code in `contractLineMappingSnapshot.ts`.
- Removed three `readCoveragePinned.ts` entries that main added for functions now guarded by `assertContractLineMutationById`.

### Verification

| Lane | Files | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: | ---: |
| PostgreSQL integration, including the portal denial matrix and route suites | 16 | 580 | 0 | 0 |
| Bucket usage overlay and wizard pool submission | 2 | 4 | 0 | 0 |
| REST authorization, middleware and coverage contracts | 15 | 302 | 0 | 0 |
| Opt-in PostgreSQL (`CONTRACT_LINE_SAVE_DB_TESTS=1`, `HOUR_BLOCK_DB_TESTS=1`) | | 521 | 0 | 10 |
| Full billing package | 691 | 5377 | 0 | 0 |
| Repaired server importer suites | 17 | 231 | 0 | 0 |

The opt-in lane covers every billing `.db` file plus the prepaid replenishment, acceptance and renewal activation suites. Its 10 skips are in two files gated on other flags.

The billing package build, billing typecheck (10,000 MiB) and server typecheck (14,000 MiB) passed on the working tree that became `add4771bef`. One unit test in `contractAuthorization.test.ts` was added after the billing typecheck.

The isolated Turbopack production build passed with two build workers, two Rayon threads and an 8,000 MiB heap. The first attempt exited 137 from a kernel out-of-memory kill. The retry used a temporary 20 GiB swap file, removed afterwards.

Not completed: `ampMigrationPipeline` timed out at 420 seconds on both the branch and plain `origin/main` and never finished on either. `catalogPriceResolution` and `contractQuantityUsageSemantics` hit the same limit on both; with longer limits they passed on the branch (226 of 226, on the merge commit).

The app, containers and timers were not started, stopped or rebuilt by this work. The file watcher may have copied merged source into the running container, which does not have main's new dependencies or migrations.

## CI repair after the main merge

CI at `ba4a6ec36f` failed for reasons this branch caused. The earlier verification did not run the static guards or the server unit suite, so it missed them.

- `guard:citus-sql`: `ServiceRateTier` passed its column list to `.returning()` through a helper, which hid the `CAST(rate AS FLOAT)` expression from the scanner in both the insert and the update. RETURNING now lists plain column names and the row schema converts the numeric string to a number. Selects keep the cast. The allowlist entry is removed.
- Two server unit contracts still looked for code that moved to `contractLineMappingSnapshot.ts`, or did not list new test fixtures in the service-period inventory. Updated both.
- `ampMigrationPipeline`: a test session user had no `user_type`, so the MSP guard refused `getDraftContractForResume`. Added `user_type: 'internal'`; assertions are unchanged. The previous section's "not completed" was a 420-second limit on the whole 124-test file, not a problem shared with main.

Verified on the tree committed with this note:

- `ampMigrationPipeline`: 119 of 124 passed in a full run. The other 5 failed with `MIGRATION_DIRECT_DATABASE_REQUIRED` and passed (5 of 5) with `DB_HOST_ADMIN` and `DB_PORT_ADMIN` set.
- `billingPortalDenialMatrix`, including the service-tier read, create, update, replace and delete cases: 311 passed.
- Full billing package: 5377 passed. Billing build, billing typecheck and server typecheck passed.
- The two server unit contract files: 75 passed. `guard:citus-sql` and its Node test passed.
- Other guards passed locally: ee-import-counterparts, ext-v2, no-tracked-env-backups, override-references, ticket-board-field-rules, hocuspocus-compose-build, service-principals-boundary, microsoft-graph-endpoints, keyboard-shortcuts-boundary and no-legacy-workflows-shims.
- `guard:temporal-readiness:fast`: 571 passed and 14 failed in two Helm test files because `helm` is not installed on this host. Not run: the bidi guard (owner-only `secrets/tenants`), the docker parity guard and the built-output workflow guard. CI covers these.

## Create-only bucket overlay repair and second main merge

### Cause and fix

`createCustomContractLine` and `copyPresetToContractLineInTransaction` insert the line and its `contract_line_services` row, then called `upsertBucketOverlayInTransaction`. Its authorizer found that membership with no pool and demanded `billing:update`, so a create-only MSP user could not create a line with a bucket overlay. Both paths now call `writeBucketOverlayInTransaction`. `authorizeConfigurationUpsert` is unchanged.

The preset copy now relies wholly on its caller for MSP `billing:create`. All callers enforce it: `copyPresetToContractLine` checks it in its transaction; both wizard and quick-add paths into `copyPresetLinesInTransaction` pass `contractAuthoringRefusal` with `create`; REST `createFromTemplate` is `guarded('create')` behind API principals that are internal or service.

Two PostgreSQL cases in `contractActionsMspAuthorization.integration.test.ts` failed with the reported refusal before the fix and pass with it. `setupCommonMocks` installs its own permission mock, so clearing only `authState` does not remove a grant. The older "protects custom line creation and presets" case does exactly that, so its create-only phase still holds update.

### Merge of `origin/main` at `c2dc8273fa`

- `bucketOverlayActions.ts`: the writer stays in `lib/billing/bucketOverlayWrites.ts`. Ported main's `assertBundledServiceRatesAreBilled`, with its stored-rate read, into the writer and kept main's error mapping in the action. Disabling the ported check fails `bundledServiceRate.writePaths` "refuses a rate written with a bucket overlay".
- `contractLineAction.ts`, `contractLineMappingActions.ts`: took main's `getContractLineBillingCycle` and `loadLineCycleOverrides`; dropped imports that this branch's guards or moved code made unused.
- `contractLineServiceActions.ts` auto-merged into a broken file: main's code used removed imports. Restored `assertContractLineClientScope` and put main's new `getTemplateServicePriceCurrencies` behind the MSP read guard.
- Main's `GET /contracts/{contractId}/billing-trace` now uses `guarded('read')` and is in the REST table; the portal matrix covers the new action.
- Test conflicts kept both sides. Main's tests needed tenant-matched internal actors. A membership fixture now prices its Fixed line, because main refuses a custom rate on an unpriced bundle. Assertions are unchanged.

### Verification

| Lane | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| PostgreSQL integration, 29 files including the portal matrix | 689 | 0 | 0 |
| Opt-in PostgreSQL and prepaid, renewal and acceptance suites | 814 | 0 | 14 |
| REST authorization, middleware and coverage contracts | 241 | 0 | 0 |
| Full billing package | 5751 | 0 | 0 |
| CI server-unit selection, 6280 files | 54235 | 22 | 2 |
| `ampMigrationPipeline` with `DB_HOST_ADMIN` and `DB_PORT_ADMIN` | 125 | 0 | 0 |

The 22 unit failures also occur on plain `origin/main` at `c2dc8273fa` (same 22): hocuspocus packages not installed on this host, `designerLocaleParity`, `workspaceTransferPreflight` and the service-period inventory (`recurringTaxRefusal.db.test.ts` unlisted). Two OpenAPI reproducibility cases hit the file-watcher limit during the full run and passed alone; the table counts them as passing.

Several opt-in files exceed the 120-second hook limit on this host; they ran with `--hookTimeout=900000`. `ampWorkspaceTaxProvider.db.test.ts` needs its own database and was not run.

Billing build, billing typecheck (10,000 MiB) and server typecheck (14,000 MiB) passed. The static guards passed except `guard:no-bidi-control-chars`, which needs PCRE2 that this host's ripgrep lacks; a scan of the changed files found none. `guard:temporal-readiness:fast` fails only in its two Helm test files because `helm` is not installed. Not run: docker parity and built-output workflow guards, and a production build.

Main moved to `73354aa0a3` while the lanes ran. It was not merged a second time. Its one conflict was two insertions at the top of the service-period inventory set, so this branch's entry moved further down; a trial merge is then clean. The lanes above were not rerun against that tip.

## Combined repair round (create/discard grants, panel refusals, and `main` merge at `0c8f0684ff`)

### Summary of changes audited and verified

- `f08fcaf87d`:
  - `packages/billing/src/actions/bucketPoolActions.ts`: `createBucketPool` requires `billing:create` under the live-line lock (`assertContractLineMutationById(..., 'create', 'live')`).
  - `packages/billing/src/actions/prepaidBlockActions.ts`: `upsertContractLinePrepaidBlock` and `upsertTemplateLinePrepaidBlock` authorize via `authorizePrepaidBlockUpsert`, which locks the line, enforces live-line client scope, inspects `contract_line_prepaid_blocks` / `contract_template_line_prepaid_blocks` under lock, and requires `billing:create` when absent and `billing:update` when present.
  - `packages/billing/tests/prepaidBlockConfigActions.db.test.ts`: covers live prepaid block, template prepaid block, and bucket pool create/update grants on PostgreSQL.
  - `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx` and `packages/billing/tests/bucketPoolEditor.refusal.test.tsx`: surfaces `ActionPermissionError` and `ActionMessageError` via `getErrorMessage` without closing/clearing the form.
  - `server/src/test/integration/billing/contractActionsMspAuthorization.integration.test.ts`: `"protects custom line creation and presets before any rows are written"` now uses `dropToCreateOnly(contractId, lineId)`.
  - `server/src/lib/api/controllers/ApiContractLineController.ts`: `unassignPlanFromClient` (served by both `DELETE /api/v1/client-contract-lines/[id]` and `DELETE /api/v1/company-contract-lines/[id]` via `unassignContractLineFromClient`) requires `billing:update`, and additionally checks `billing:delete` on both effective user and delegated principal before any write when `discard_unbilled_periods=true`. OpenAPI route specs, `docs/api/CHANGELOG.md`, `sdk/docs/openapi/*`, `ee/server/src/chat/registry/apiRegistry.generated.ts`, and `server/src/lib/mcp/registry.generated.ts` match.
  - `server/src/test/integration/exportedInvoiceDeletion.integration.test.ts`: supplies `{ user_id: auth.userId, user_type: 'internal', tenant: auth.tenant }` in the `withAuth` mock while preserving T003 assertions.
- `e34ca7e5ea`: merged `origin/main` (`0c8f0684ff`); audited all four conflict resolutions (`contractLineServiceConfigurationActions.ts`, `contractLineUnitPricingActions.ts`, `rateReviewActions.ts`, `upsertUsageConfiguration.refusedMeasurementMode.test.ts`) and confirmed `inCommitHookTransaction`, locks, MSP/transactional guards (including `clearContractLineIgnoredRates`), and error handling are intact.
- `a5bd555179`: extended `packages/billing/tests/prepaidBlockPanel.test.tsx` with `ActionPermissionError` refusal tests for `PrepaidBlockPanel` and `TemplatePrepaidBlockPanel` (refused create/edit keeps editor open with user edits preserved and does not call `onChanged`; refused load renders error).
- Document templates remain guarded with MSP `billing_settings` grants (no code change; `RELEASE_NOTES.md` intact).

### Verification on `a5bd555179`

All checks ran offline against loopback PostgreSQL (`127.0.0.1:5432`) using disposable `test_billing_repair_*` databases (dropped afterward). The app server, containers, and timers were not started or modified.

| Lane | Files | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: | ---: |
| `exportedInvoiceDeletion.integration.test.ts` (incl. T003 exported & validating) | 1 | 29 | 0 | 0 |
| REST authz, middleware, sibling intersection & permission-coverage contracts | 10 | 253 | 0 | 0 |
| OpenAPI & MCP/chat registry reproducibility (`openapiArtifacts`, `openApiArtifactReproducibility`) | 2 | 8 | 0 | 0 |
| `automaticInvoices.recurringDueWork.ui.test.tsx` | 1 | 37 | 0 | 0 |
| PostgreSQL integration lane (unassign routes, contract-line routes, MSP authz, portal denial matrix, bundled rates, membership, config identity, bucket pools/overlays/reports, rate review, repeat save, removed-line readers) | 16 | 535 | 0 | 0 |
| Opt-in PostgreSQL workspace-db lane (`CONTRACT_LINE_SAVE_DB_TESTS=1`, `HOUR_BLOCK_DB_TESTS=1`, `--hookTimeout=900000`) | 6 | 102 | 0 | 0 |
| Full `@alga-psa/billing` package (`--maxWorkers=2`, incl. `bucketPoolEditor.refusal` & `prepaidBlockPanel`) | 723 | 5889 | 0 | 0 |

Commands run:

```sh
cd server && TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 TEST_DB_NAME=test_billing_repair_exported DB_NAME_SERVER=test_billing_repair_exported DB_NAME=test_billing_repair_exported DB_USER_ADMIN=postgres DB_USER_SERVER=app_user DB_PASSWORD_ADMIN="$(cat ../secrets/postgres_password)" DB_PASSWORD_SERVER="$(cat ../secrets/db_password_server)" ../node_modules/.bin/vitest run --coverage.enabled=false --project node --no-file-parallelism src/test/integration/exportedInvoiceDeletion.integration.test.ts
cd server && SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run --coverage.enabled=false --project node --no-file-parallelism apiBillingContractLineAuthorization apiBillingSiblingPrincipalIntersection apiContractLineBulkBody apiAssetAuditController costRateActions contractWizardResume.clientOwnedDraft controllerPermissionCatalog.contract permissionCoverage.contract middleware.apiKeyAuth apiContextPermission
cd server && SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run --coverage.enabled=false --project node --no-file-parallelism src/test/unit/openapiArtifacts.test.ts src/test/unit/api/openApiArtifactReproducibility.test.ts
cd server && SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run --coverage.enabled=false --project jsdom --no-file-parallelism src/test/unit/billing/automaticInvoices.recurringDueWork.ui.test.tsx
cd server && TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 TEST_DB_NAME=test_billing_repair_int DB_NAME_SERVER=test_billing_repair_int DB_NAME=test_billing_repair_int DB_USER_ADMIN=postgres DB_USER_SERVER=app_user DB_PASSWORD_ADMIN="$(cat ../secrets/postgres_password)" DB_PASSWORD_SERVER="$(cat ../secrets/db_password_server)" ../node_modules/.bin/vitest run --coverage.enabled=false --project node --no-file-parallelism --testTimeout=60000 clientContractLineUnassign.routes contractLineService.routes contractActionsMspAuthorization billingPortalDenialMatrix bundledServiceRate.writePaths contractLineServiceMembershipAuthz contractLineServiceConfigurationIdentity templateBucketPoolRoundTrip bucketPoolActions.integration bucketUsageReport.integration client-owned-contracts-resource-semantics contractServicesPerSeatRateReview contractLineRepeatSaveNoOpAndConflicts bucketUsageOverlayIntegration wizardBucketPoolSubmission removedContractLineReaders
cd server && TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 TEST_DB_NAME=test_billing_repair_optin DB_NAME_SERVER=test_billing_repair_optin DB_NAME=test_billing_repair_optin DB_USER_ADMIN=postgres DB_USER_SERVER=app_user DB_PASSWORD_ADMIN="$(cat ../secrets/postgres_password)" DB_PASSWORD_SERVER="$(cat ../secrets/db_password_server)" CONTRACT_LINE_SAVE_DB_TESTS=1 CONTRACT_LINE_SAVE_DB_HOST=127.0.0.1 CONTRACT_LINE_SAVE_DB_PORT=5432 CONTRACT_LINE_SAVE_DB_USER=app_user CONTRACT_LINE_SAVE_DB_PASSWORD="$(cat ../secrets/db_password_server)" CONTRACT_LINE_SAVE_DB_NAME=test_billing_repair_optin HOUR_BLOCK_DB_TESTS=1 HOUR_BLOCK_DB_HOST=127.0.0.1 HOUR_BLOCK_DB_PORT=5432 HOUR_BLOCK_DB_USER=app_user HOUR_BLOCK_DB_PASSWORD="$(cat ../secrets/db_password_server)" HOUR_BLOCK_DB_NAME=test_billing_repair_optin ../node_modules/.bin/vitest run --config vitest.workspace-db.config.ts --hookTimeout=900000 contractLineSaveAction.authz.db contractLineSave.db prepaidBlockConfigActions.db prepaidBlockWizardSubmission.db quickAddContractSave.db prepaidBlockTemplateClone.db
npm test -w @alga-psa/billing -- --maxWorkers=2
npm run build -w @alga-psa/billing
NODE_OPTIONS=--max-old-space-size=10000 npm run typecheck -w @alga-psa/billing
NODE_OPTIONS=--max-old-space-size=14000 npm run typecheck -w server
```

- **Static guards**: passed `guard:citus-sql`, `guard:ee-import-counterparts`, `guard:ext-v2`, `guard:no-tracked-env-backups`, `guard:override-references`, `guard:ticket-board-field-rules`, `guard:hocuspocus-compose-build`, `guard:service-principals-boundary`, `guard:microsoft-graph-endpoints`, and `guard:keyboard-shortcuts-boundary`. `guard:no-bidi-control-chars` could not run directly (host ripgrep lacks PCRE2); a Python scan across all 130 branch-changed files found zero bidi control characters.
- **Builds & typechecks**: `@alga-psa/billing` build (both `tsup` stages), `@alga-psa/billing` source + tooling typechecks (`10000` MiB), and `server` typecheck (`14000` MiB) all passed.
- **Isolated Next.js production build**: first attempt of `npm run build:turbo -w server` (`NEXT_BUILD_CPUS=2`, `RAYON_NUM_THREADS=2`, `NODE_OPTIONS=--max-old-space-size=8000`, `NEXT_DIST_DIR=.next-billing-repair-check`) inside a private mount namespace (empty `tmpfs` over `secrets/tenants`) exited 137 (OOM with 2 GiB host swap). Retry with a temporary 16 GiB swap file compiled in 8.4 min, generated 79/79 static pages, wrote `BUILD_ID` (`build-1798857526261`), `routes-manifest.json`, and `server/app-paths-manifest.json`, and exited 0. The temporary swap file and `.next-billing-repair-check` directory were removed immediately afterward, leaving `secrets/tenants` permissions untouched (`drwx------ 2 installer alga`).
- **Exclusions (host-only / inherited `main`)**: Helm tests (`helm` not installed), `guard:no-bidi-control-chars` ripgrep PCRE2 invocation (replaced by Python scan of changed files), docker parity / built-output workflow guards, and unrelated `main` failures (lint spacing / `invoiceQueries.ts` `user_type` from PR #5333; `workspaceTransferPreflight` from PR #5305; host-missing `hocuspocus` packages).

### Post-push conflict resolution with `origin/main` (`01d80c1934`)

After pushing `53b2678cc6`, GitHub reported PR #5112 as `mergeable: false` (`mergeable_state: "dirty"`), preventing `pull_request` workflows from running. Merged `origin/main` (`01d80c1934`) in `3365b6fd55`:

- Resolved four content conflicts:
  - `packages/billing/src/lib/billing/contractAuthorization.ts`: retained `assertMspBillingPrincipal` and `assertMspBillingPermission` alongside `main`'s identical `hasMspBillingPermission`.
  - `server/src/app/api/v1/integrations/rmm/[provider]/device-sync/route.ts` and `sync/route.ts`: combined `main`'s `rmmDeviceSyncUpdateSchema` / `rmmSyncTriggerSchema` imports with the branch's `hasApiContextPermission` guard.
  - `server/src/test/unit/product/support/coverageDefinitions.ts`: retained both `mspBillingPermissionError` and `main`'s `loadAuthorizedWorkflowTask` / `applyWorkflowTaskAccess`.
- Guarded `main`'s newly added `repairContractLineServiceConfiguration` in `packages/billing/src/actions/contractLineServiceActions.ts` with `assertContractLineMutationById(trx, user, tenant, contractLineId, 'update', 'live')` and added it to `server/src/test/integration/billing/billingPortalDenialMatrix.integration.test.ts`.
- Post-merge verification on `3365b6fd55`:
  - Focused billing boundary/authz/panel refusal lane (`billingMspActionBoundary`, `contractAuthorization`, `bucketPoolEditor.refusal`, `prepaidBlockPanel`): 4 files, 48 passed, 0 failed, 0 skipped.
  - REST authorization, sibling intersection, permission/read coverage, and OpenAPI/MCP/chat registry reproducibility: 9 files, 235 passed, 0 failed, 0 skipped.
  - PostgreSQL integration lane (`exportedInvoiceDeletion`, `billingPortalDenialMatrix`, `clientContractLineUnassign.routes`, `contractActionsMspAuthorization`, `contractLineService.routes`): 5 files, 428 passed, 0 failed, 0 skipped.
  - Static guards (`guard:citus-sql`, `guard:ee-import-counterparts`, `guard:ext-v2`, `guard:no-tracked-env-backups`, `guard:override-references`, `guard:ticket-board-field-rules`, `guard:hocuspocus-compose-build`, `guard:service-principals-boundary`, `guard:microsoft-graph-endpoints`, `guard:keyboard-shortcuts-boundary`): all passed.
  - `@alga-psa/billing` build passed; `@alga-psa/billing` and `server` typechecks reported 0 errors in branch/billing/server files (only `TS2307: Cannot find module 're2js'` in `shared/rmm/alerts/legacyMessagePattern.ts`, added by `origin/main` after host `node_modules` installation).
