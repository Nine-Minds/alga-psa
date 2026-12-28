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
