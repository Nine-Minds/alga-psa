# Scratchpad — Restrict tax configuration and client billing helper actions to MSP principals and the target client

- Plan slug: `2026-11-12-security-billing-tax-and-helper-scope`
- Created: `2026-11-12`

## What This Is

Rolling notes for the consolidated plan. Findings were written against earlier merge commits; the status below was checked by reading main at `88c634d5b5` (read-only).

## Per-finding status on main (2026-11-12)

IDs below are the `features.json` IDs (F001-F011 are the eleven source findings in that order; F012-F024 are the extra features). An earlier draft of this section used a different numbering (it called authorizeMembershipWrite F002 and loadChargeComputeTaxContext F009); that numbering is gone, use only these.

- F001 `updateUsageRecord` (packages/billing/src/actions/usageActions.ts): STILL PRESENT. Only `hasPermission(billing, update)` at :346-349; loads any tenant `usage_id`; writes caller-supplied client_id/service_id at ~:426-443. No `user_type`/`clientId` check anywhere in the file. `getUsageRecords` (:587) still returns `usage_tracking.*` tenant-wide; `getClients` (:669) has no permission check (covered by F013 and T001).
- F002-F007 (packages/clients/src/lib/billingHelpers.ts): STILL PRESENT, line numbers unchanged. All use `_user` with no check. Mapping: F002 `updateClientTaxSettingsAsync` :472, F003 `updateClientTaxExemptStatusAsync` :497, F004 `addTaxRateAsync` :272, F005 `updateClientBillingScheduleAsync` :190, F006 `createNextBillingCycleAsync` :177, F007 `setClientTemplateAsync` :424. Callers confirmed: TaxSettingsForm.tsx:158,171; TaxRateCreateForm.tsx:152; ClientBillingSchedule.tsx:347,367; BillingConfiguration.tsx:138; TaxSettingsForm mounted ungated at ClientDetails.tsx:1544. Other helpers in the same file (prepaid alert settings, :558-:605) already do the right thing with `hasPermission(_user, 'billing_settings', ...)`, a local precedent.
- F008 `updateTaxRate` (taxRateActions.ts:234-243): STILL PRESENT. `assertPsaOnlyTenantAccess` + `billing:update` only. `addTaxRate` (:182) billing:create, `deleteTaxRate` (:335) billing:delete: same gap (F014).
- F009 `updateTenantTaxSettings` (taxSettingsActions.ts:1035-1046): STILL PRESENT. `billing:update` only. Same shape in many sibling actions (:131,:231,:281,:433-600,:606,:633,:833,:960,:1131); `updateClientTaxExemptStatus` (:633) uses `client:update` (F015).
- F010 `loadChargeComputeTaxContext` (billingEngine.ts:1006-1115): STILL PRESENT. `profileRows` query at :1059-1062 filters by `billing_profile_id` only. Work-item profile still comes from `COALESCE(tickets.billing_profile_id, projects.billing_profile_id, ...)` (:2759-2760, ~:6107-6112). Write side: `updateTicketInTransaction` (optimizedTicketActions.ts:2513+) has no `client_billing_profiles` check (grep finds none in that file) while `ticketActions.ts:1628-1640` does; create path validates in `TicketModel.resolveTicketBillingProfileId` (shared/models/ticketModel.ts:975-1000). FK is `(tenant, billing_profile_id)` only (migration 20260816010000:173-178); PK of `client_billing_profiles` is `(tenant, billing_profile_id)`, so a composite FK needs a new unique key (F023).
- F011 `authorizeMembershipWrite` (packages/billing/src/lib/billing/contractLineMembership.ts:411-450): STILL PRESENT. `removeServiceFromContractLineInTransaction` (:505-512) takes no line lock; `applyContractLineServiceMembershipChangesInTransaction` (:526-540) runs removals before any add authorization (F019). Server action `removeServiceFromContractLine` (contractLineServiceActions.ts:425-450) calls it directly. REST `ContractLineService.ts` (:800-945) mutates membership with its own queries, no lock (F020).

No finding looks fixed; `verifyFirst` is set only on extra features whose current state was not fully traced (F015, F020, F024). Implementers should still re-confirm each finding before changing code.

## Decisions

- (2026-11-12) One shared principal+permission assertion rather than per-file checks. Existing near-duplicates: `assertMspContractBillingPermission` (packages/billing/src/lib/billing/contractAuthorization.ts:13), `assertMspPermission` (packages/clients/src/lib/authHelpers.ts:43), `isMspPrincipalUserType` (packages/types/src/constants/userTypes.ts:35). Mirror the contract helper (tenant match, MSP principal, `E2E_AUTH_BYPASS` does not bypass principal/tenant).
- (2026-11-12) `packages/clients` has no dependency on `@alga-psa/billing` (checked package.json), so "route the form through the canonical billing action" needs either a shared implementation in `shared/billingClients` or a delegate that both packages call. Do not add a clients->billing dependency (cycle risk).
- (2026-11-12) Resolved contradictions. Rule A: `addTaxRateAsync` creates a tenant-wide rate, so it delegates to / enforces the same MSP principal + dedicated tax-configuration permission as canonical `addTaxRate` (no `billing:create` wording for it). Rule B: per-client tax mutations (`updateClientTaxSettings[Async]`, `createDefaultTaxSettings`, `updateClientTaxExemptStatus[Async]`) are MSP principal + `billing:update` (`client:update` for exemption) + target-client check, canonical and helper alike; the dedicated permission is NOT required (per-client exemption is not tenant-wide tax configuration). F002, F003, F004, F014, F015, F016, T004, T006, T008, T018, T019 and the PRD all follow A and B.
- (2026-11-12) Prepare Human Review guide must demonstrate each of the 11 findings individually (first three source cards require it); recorded in PRD Definition of Done.
- (2026-11-12) Dedicated tax permission modelled after the accounting_integrations entries in the catalog (msp-only, explicit defaultGrants). Existing `tax:read` is msp:Admin only and used by FinancialService.

## Discoveries / Constraints

- Client Admin default grants include `billing:create|read|update` (catalog.cjs:95-97 region). Any billing-only permission check is therefore not a security boundary against portal admins.
- `getClientBillingProfiles` (packages/tickets/src/actions/clientLookupActions.ts:113-123) lets an internal `client:read` user obtain another client's profile id.
- Existing integration test patterns to copy: `server/src/test/integration/billing/contractLineServiceMembershipAuthz.integration.test.ts`, `contractActionsMspAuthorization.integration.test.ts`, `contractBillingTrace.integration.test.ts` (which currently asserts the foreign-profile billing behavior; update that expectation with the fix).
- Plan overlap: `ee/docs/plans/2026-11-12-security-authz-kernel-and-workflow-fail-closed/` is a sibling security plan; reuse its kernel if it lands first rather than duplicating the assertion.

## Commands / Runbooks

- Find unguarded wrappers: `grep -n "_user" packages/clients/src/lib/billingHelpers.ts`
- Find profile writers: `grep -rn "billing_profile_id" packages/tickets/src packages/projects/src shared/models server/src/lib/api/services`
- Pre-flight for the composite FK: select tickets/projects whose `billing_profile_id` is not null and whose profile `client_id` differs from the row's `client_id` (tenant-scoped; Citus: see citus-migration-gotchas for stale local heap rows).

## Links / References

- Source cards: `source-findings.md` (verbatim).
- Standards: `docs/AI_coding_standards.md`.

## Open Questions

- See PRD "Open Questions" (client-originated usage, permission granularity, auto-grant to custom MSP roles).
- (2026-11-12) prdRefs now resolve: the five per-area lead-ins in PRD are `####` headings under `### Per-area fix approach`. F006 and F018 now state the MSP-principal requirement explicitly (MSP principal + billing:create + target-client + canCreateNextBillingCycle), matching T004, F005, F007 and the PRD.

- Rollout rule (resolved): unowned work-item profiles are rejected explicitly by loadChargeComputeTaxContext (F010/T014), never silently ignored; the engine change ships with or before the FK, and the data-fix/report step clears legacy bad rows before the FK. A legacy bad row hit at invoice time fails that charge computation (invoice run fails/flags) until corrected.

## Implementation baseline

- Checked `origin/main` at `ecd1fe7b1a`. The shared authorization kernel is present in `packages/authorization`. The older plan's membership note is partly obsolete: server-action removal and bulk apply already take the parent lock (`contractLineMembership.ts:538–574`).
- Rollout: synchronize the PSA-only `tax_configuration:create/update/delete` catalog entries before starting the application revision with enforcement. The forward migration scopes writes to this resource. The catalog's default MSP Admin and Finance roles receive the grants. Tenant-authored custom roles need explicit grants for the tax configuration tasks their operators still perform. Check the migration's skipped/failed tenants before enabling enforcement.

- F013 refutation for one historical subpath: `origin/main@ecd1fe7b1a:packages/billing/src/actions/usageActions.ts:645–665` ends with the eligible-lines action. The dashboard now uses the paginated `ClientPicker` (`UsageTracking.tsx:674,818`) and has no usage-specific `getClients` export. The remaining five entry points are in scope.
- F015 confirmed at main. `taxSettingsActions.ts:235–616,851–915,978–1105,1149–1177` has tenant tax configuration writes previously authorized through generic billing permissions, interleaved with per-client actions that need separate entity permissions. The original exported `createDefaultTaxSettingsInternal` had no external TypeScript caller and was removed from the server-action module.
- Cycle eligibility now refuses another manual cycle while the newest active cycle still ends in the future. Previously the check always returned true for any existing client and exposed `isEarly` only as a warning.

- F024 confirmed at `ecd1fe7b1a:packages/projects/src/models/project.ts:364,417` and `server/src/lib/api/services/ProjectService.ts:373,455`. The common project payload preparation previously touched only completion history. It now validates profile assignment on both paths and clears a retained profile on a client move.
- Legacy profile remediation reports each affected ticket or project and clears its profile reference without changing its client. The forward migration then adds the tenant/client/profile unique key and matching foreign keys. The original tenant/profile foreign keys are retained. On Citus the migration requires colocation and truncates stale local heaps through the Citus function before adding relational constraints. Review the migration logs before retrying any invoice run that encountered a legacy reference.

- F011/F019 partial refutation pinned to `ecd1fe7b1a:packages/billing/src/lib/billing/contractLineMembership.ts:399–415,538–574`. The older unlocked server removal and bulk-removal paths were already gone. F020 remained at `server/src/lib/api/services/ContractLineService.ts:885–1115`: add and update used only the tenant billing lock, while removal took neither the tenant nor the line lock. The draft shares one live-first resolver with REST and the server actions, and resolves membership permissions in the writing transaction.

## Finding resolutions

The finding IDs map to the six original cards in [source-findings.md](source-findings.md). Test IDs refer to [tests.json](tests.json).

| Finding | Enforcement point | Regression evidence |
| --- | --- | --- |
| F001 Usage dashboard update | `usageActions.ts` checks MSP permission and both client scopes in the transaction. It validates the stored and resulting attribution before applying bucket deltas. | T001–T002 compare usage and bucket rows after denial, exercise both ends of a client move, and allow an authorized update. |
| F002 `updateClientTaxSettingsAsync` | `shared/billingClients/taxSettings.ts` applies `billing:update` and client update scope for both entry points. | T004 and T008 check denial and a successful write with the entity grant. T010 checks the billing-only form path. |
| F003 `updateClientTaxExemptStatusAsync` | The shared exemption mutation applies `client:update`, verifies client scope, and writes the exemption and its audit record together. | T004, T008 and T018 cover both entry points and compare the client and audit rows on denial. T010 covers an exemption-only editor without tax settings. |
| F004 `addTaxRateAsync` | `shared/billingClients/taxRates.ts` applies `tax_configuration:create` and the same date and overlap validation for both callers. | T004, T006 and T019 cover portal denial, an MSP billing creator without the dedicated grant, invalid rates, overlaps and valid creation. |
| F005 `updateClientBillingScheduleAsync` | `shared/billingClients/clientBillingMutations.ts` checks `billing:update` and client scope under the tenant billing lock before applying the cadence. | T004 compares the affected state on denial and allows the cadence operation. T010 covers the independent schedule and cycle controls. |
| F006 `createNextBillingCycleAsync` | The shared cycle writer checks `billing:create`, client scope and the latest active cycle under the tenant billing lock. | T004 and T005 verify denial and confirm that a second manual call leaves the cycle rows unchanged. |
| F007 `setClientTemplateAsync` | `shared/billingClients/invoiceTemplates.ts` checks `billing:update` and client scope, then accepts a tenant-owned custom template or a standard template. | T004 tests principal, client and foreign-template denial and verifies saved custom and standard assignments. T010 verifies the control gate and a server denial on save. |
| F008 `updateTaxRate` | `taxRateActions.ts` requires the dedicated action grant inside the transaction. | T006 checks create, update and delete, including denials against a real stored rate and successful MSP mutations. |
| F009 `updateTenantTaxSettings` | `taxSettingsActions.ts` requires `tax_configuration:update` before changing tenant delegation. | T007 compares tenant settings before and after portal and MSP denials and checks an authorized update. |
| F010 `loadChargeComputeTaxContext` | `billingEngine.ts` validates the effective client's profiles before reading or provisioning their tax settings. The shared work-item validator and composite foreign keys enforce persistence ownership. | T014 exercises charge computation with a legacy ticket assignment. T015–T017 cover writer validation, client changes and migration remediation. |
| F011 `authorizeMembershipWrite` | `contractLineMembership.ts` locks the tenant and live parent first, with template fallback for template-capable callers. REST live-line add, update and removal take that same lock. | T011–T013 cover both write orders, placement of the bulk-removal lock, REST serialization and create-vs-update decisions. See the baseline partial refutation above. |

## Supporting requirements

- F012/F016. T003 proves uniform denial and principal/tenant isolation even with the test bypass set. T009 checks both default MSP roles, excludes client roles, and re-runs the existing-tenant synchronization. Custom MSP roles need explicit `tax_configuration` grants before enforcement. The PSA-only catalog migration runs before deployment of the enforcing actions.
- F013. T001–T002 cover the five current usage actions. The `getClients` refutation above is pinned to `ecd1fe7b1a`. The current `packages/billing/src/components/billing-dashboard/UsageTracking.tsx:674,818` renders the shared paginated `ClientPicker`.
- F014/F015. T006–T008 and T019 cover the dedicated tax configuration actions and the independent client-entity grants. Tax component create and reassignment also verify that their parent rate belongs to the tenant. Threshold and holiday lookups use parent ownership through the tax rate.
- F017/F018. T004, T005, T010 and T018–T019 cover shared writes, cycle eligibility, independent controls and audit behavior. The client package gets shared mutations from `shared/billingClients`. The invoice-template picker applies both loading state and its write permission. An exemption denial leaves the form available for retry when calculation settings are absent.
- F019/F020. T011 runs both add/remove orders on live and template lines. T012 and T013 check `pg_blocking_pids` from another connection while the first transaction holds the parent row lock. The REST service addresses live contract lines.
- F021–F024. T014–T017 cover profile consumption, ticket and project persistence, and the composite relationship. The model and REST project service both call `projectInsertWithCompletion` and `projectUpdateWithCompletion`. REST ticket creation validates inherited and internally supplied profiles through `TicketModel`. The public request schema is unchanged.

T016 evidence from the previous disposable Citus 12.1 run still applies to migration blob `e4629c982dae5033c681bf1fddf01d23a2a52a63`. It verified preexisting local heap rows, logged and cleared invalid ticket and project assignments, rejected invalid references through both foreign keys, and reapplied the migration. The PostgreSQL regression runs the preflight against temporary tables and checks that both constraints reject foreign references. The migration preserves the work item's client and clears only its invalid profile. Before running invoices again after remediation, review the migration's ticket and project IDs.

## Offline verification

The implementation commits for this recovery are `965c99f852` and `e30c745076`. Database suites ran from `server/` with `vitest run --maxWorkers=1` against isolated PostgreSQL test databases. The application server was unnecessary for these checks.

| Vitest suites | Passed |
| --- | ---: |
| `mspPermission`, `TaxSettingsForm.permissions`, `invoiceCopyRecipientsSave`, `authorizeMembershipWrite`, `cadenceResyncWiring`, `taxRateActions.deleteErrorLeak`, `usageActions.effectiveDate`, both permission-coverage contract suites, `usageContractSemantics.ui` and `usageTrackingPickerDecoupling.static` | 64 |
| `taxAndUsageAuthorization`, `permissionCatalogSync` and `contractActionsMspAuthorization` | 42 |
| `workItemBillingProfileOwnership` and `contractBillingTrace` | 24 |
| `contractLineServiceMembershipAuthz`, `contractLineMidPeriodTrueUpApi` and `contractServicesPerSeatApi` | 65 |
| `defaultTaxRate`, `taxRateCaps.db`, `taxSettingsSharedCreateDefault` and `taxSettingsEnsureDefault` | 49 |

The build uses the repository's `npm run build` entry point, which builds the Community production bundle. `NEXT_DIST_DIR=.next-draft-billing/recovery-ce` keeps the output outside the active server store. A private mount namespace exposes an empty directory at the workspace tenant-secrets path so Turbopack can trace dependencies without reading tenant secrets. A first build retry ran alongside a full typecheck and the host killed the Next worker for memory pressure. Both the next run and the final rerun with template ownership completed compilation, page-data collection and all 78 static pages. The final build exited zero at `e30c745076`. See `/tmp/alga-recovery-build-template.log`.

Typechecking passed in the authorization, billing, clients, projects, shared and tickets workspaces with `npm run typecheck -w <workspace>`. The final server check passed with `NODE_OPTIONS=--max-old-space-size=15000 npm run typecheck -w server -- --incremental --tsBuildInfoFile .next-draft-billing/server-recovery.tsbuildinfo`. Its log is `/tmp/alga-recovery-server-types-verified.log`.

## Shared live and template line IDs

Membership reads and writes resolve the live parent first and fall back to the template if the ID has no live parent. The membership writer resolves the parent under the tenant billing lock and locks the selected row before reading its membership. The template services manager passes an explicit template selection for reads, additions and removals. The regression in `contractLineServiceMembershipAuthz.integration.test.ts` seeds distinct memberships under a shared line ID and checks the list, individual membership, configuration, edit and removal paths. It verifies that edits and removals in each parent preserve the other parent.

The review rerun passed 76 PostgreSQL integration tests, 64 unit and component tests and nine authorization coverage tests. The template-service integration suite uses a persisted MSP fixture with billing grants. The checks passed with `npm run typecheck -w @alga-psa/billing`, including tooling tests, and `npm run typecheck -w server -- --incremental --tsBuildInfoFile .next-draft-billing/server-recovery.tsbuildinfo`.

### Settings and configuration saves

Line settings and hourly, usage and bucket configuration saves now use the same live-first parent resolver as their reads. The writing transaction takes the tenant billing lock and locks the selected parent. `ContractTemplateDetail.tsx` explicitly selects the template parent when saving settings. Template rate saves skip reconciliation of live billing obligations.

Four PostgreSQL regressions in `contractLineServiceMembershipAuthz.integration.test.ts` exercise the default live target and explicit template saves with distinct values under a shared ID. They verify that each write preserves the other parent's values. The follow-up passed all 80 tests across the membership authorization, template service types, mid-period true-up and per-seat integration suites. All 100 tests across the 10 affected unit, component and authorization coverage suites passed. The billing workspace typecheck, including tooling, and the incremental server typecheck passed again.

## Restoring the Seattle workspace after offline review

The application server, the system `alga-workspace-stack.service` Compose watcher and the user `alga-workspace-source.timer` are stopped. PostgreSQL and the other previously running dependencies remain available. The temporary manual-start override has been removed.

When authorized to bring the application online, start the stack service and then resume the source timer. The first command runs the workspace bootstrap and starts the application as part of restoring the watcher.

```sh
sudo systemctl start alga-workspace-stack.service
systemctl --user start alga-workspace-source.timer
curl -fsS "http://$(tailscale ip -4):3000/api/readyz"
```

## Draft Implementation repair

The repair starts at `8fdb130fcafd80dbe4b14b969f69a038a41da5d3`. The Draft Implementation logs are in `/home/alga/card-reviews/f26c78dd-4b84-407d-9a36-1df0384a46d6/draft-repair/`.

### Direct project profile assignment (F010, F022, F024, T017)

`assignProjectBillingProfile` retains its billing update gate. It locks and reads the tenant-scoped project row within the writing transaction, then uses `assertOwnedActiveBillingProfile` for a non-null assignment. The validator takes a shared lock on the selected profile and checks its owner and active status. Explicit null clears the assignment. An unknown project produces an error.

From `server/`, run against the isolated test database:

```sh
TEST_DB_PORT=5432 TEST_DB_NAME=test_billing_draft_repair \
  ../node_modules/.bin/vitest run --maxWorkers=1 \
  src/test/integration/billing/workItemBillingProfileOwnership.integration.test.ts \
  -t 'direct project assignment'
```

The test invokes the action with an internal session fixture and a persisted billing role. It rereads the project after every call through an independent database query.

| Requested profile | Observed result after repair | Database assertion |
| --- | --- | --- |
| Archived, owned by project client | Rejected with archived-profile error | Entire project row equals the saved pre-call row |
| Active, owned by another client | Rejected with ownership error | Entire project row equals the saved pre-call row |
| Active, owned by project client | Returns `{ success: true }` | Previously empty profile field equals the requested profile |
| Explicit null | Returns `{ success: true }` | Previously assigned profile field is null |

Before the action fix, the archived case returned success and the saved row changed to the archived profile. The other three cases passed. See `project-before.log`. After the repair, all 28 tests passed across `workItemBillingProfileOwnership.integration.test.ts` and `contractBillingTrace.integration.test.ts`. See `project-and-engine.log`.

### Contract line membership package export (F011, F019, F020, T011–T013)

The public subpath resolves `dist/lib/billing/contractLineMembership.mjs`. The build emits the authorization entry, target resolver, billing lock, and client scope gate as individual ESM files. The built scope gate uses the shared package export for the existing client-scope implementation. The action module and REST service use the same permission classifier and parent lock. REST keeps its public package import. Authorization still inspects the locked parent's membership and configuration, with live-first resolution and explicit template selection.

From the repository root, with workspace dependency artifacts available:

```sh
npm run build -w @alga-psa/shared
npm run build -w @alga-psa/billing
node --no-experimental-strip-types --test scripts/tests/billing-membership-build-runtime.test.mjs
```

The first billing tsup pass cleans `dist/` before emitting files. On Node 22, the regression test passed with type stripping disabled and resolved the public subpath to the emitted `.mjs`. Both named exports loaded as functions. See `shared-build.log`, `billing-build.log`, `node-esm.log`, and `node-esm-no-strip.log`.

### Tax configuration rollout (F016, T009)

[Release notes](RELEASE_NOTES.md) cover the dedicated create, update, and delete grants, catalog synchronization for the default MSP Admin and Finance roles, custom MSP role grants, and existing per-client permissions. The navigation refers to the existing Security permissions and user roles tabs and Billing Tax tab.

### Prepare Human Review handoff

Start with the archived-profile before and after logs and the native Node import test. The existing guide at `http://100.92.73.110:8765/index.html` is pinned to the starting revision and serves as historical evidence. When authorized to restore the app, verify the deployed revision and attach a new HTML guide showing each of the eleven findings across the six source cards. Include allowed and denied operations with database state, archived and foreign profile rejection, profile assignment and clearing, and concurrent membership changes on live and template lines. Preserve the `ecd1fe7b1a` refutations for the removed usage-specific `getClients` export and the already locked server removal and bulk paths. The previous disposable Citus evidence remains pinned to the original migration blob.

At assignment entry the application server was already running. It was stopped along with the Compose watcher and the user source timer. Restoring the dependencies briefly started the application via the workflow worker's Compose dependencies. The app was stopped again when detected, and review was kept offline.

The user source service also reconciled independently while the timer was inactive. That brought up the baseline server briefly. The server was stopped again and a temporary user systemd condition now blocks reconciliation while offline checks are in progress. When authorized to restore the environment, remove the condition before following the earlier workspace restoration steps.

```sh
runtime_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
rm -f "$runtime_dir/systemd/user/alga-workspace-source.service.d/90-draft-repair-offline.conf" \
  "$runtime_dir/alga-draft-repair-offline"
systemctl --user daemon-reload
```

The action and build repairs are in `61eb6f7a8f78f07eebd949dd3114a25727268f27` and `119c64a1893c45ed2cce3032c05654da0bffbf27`. The publication fact and `revision.txt` in the evidence directory identify the final PR head including the rollout notes.

### Repair verification commands

Run the following from `server/` with the workspace PostgreSQL connection pointed at an isolated test database. On Seattle, set `TEST_DB_PORT=5432`, `DB_HOST=127.0.0.1`, `DB_PORT=5432`, and set both `DB_NAME_SERVER` and `TEST_DB_NAME` to `test_billing_draft_repair_full`. Use the workspace database credentials from `secrets/`.

```sh
../node_modules/.bin/vitest run --maxWorkers=1 workItemBillingProfileOwnership contractBillingTrace
../node_modules/.bin/vitest run --maxWorkers=1 contractLineServiceMembershipAuthz contractTemplateLineServiceTypes contractLineMidPeriodTrueUpApi contractServicesPerSeatApi
../node_modules/.bin/vitest run --maxWorkers=1 taxAndUsageAuthorization permissionCatalogSync contractActionsMspAuthorization defaultTaxRate taxRateCaps.db taxSettingsSharedCreateDefault taxSettingsEnsureDefault projectCompletionWriters
../node_modules/.bin/vitest run --maxWorkers=1 mspPermission TaxSettingsForm.permissions invoiceCopyRecipientsSave authorizeMembershipWrite cadenceResyncWiring taxRateActions.deleteErrorLeak usageActions.effectiveDate permissionCoverage.contract readAuthorizationCoverage.contract usageContractSemantics.ui usageTrackingPickerDecoupling.static contractLineUpdate.clientCadenceFrequency contractAuthoringDecouplingChecklist.static
```

For the offline Community build, run `NEXT_DIST_DIR=.next-draft-billing/repair-ce npm run build` from the repo root as `alga` inside a private mount namespace. Bind an empty directory over the `secrets/tenants` path inside that namespace. The build log is `community-build.log`. The output is isolated from the workspace supervisor's active store.

| Fresh regression run | Passed | Evidence |
| --- | ---: | --- |
| Project profile ownership and billing engine | 28 | `project-and-engine.log` |
| Membership authorization, concurrency, shared IDs, template service types, true-ups, and per-seat API | 80 | `membership-verified.log` |
| Tax and usage authorization, client helpers, catalog sync, MSP contract authorization, tax defaults and caps, and project completion writers | 112 | `tax-permissions-project-verified.log` |
| Unit, component, and authorization coverage | 91 | `unit-coverage.log` |
| Native Node ESM package regression | 1 | `node-esm-no-strip.log` |

The repair leaves the REST contract, live/template target resolver, permission classifier, and migrations intact. The ownership migration still hashes to `e4629c982dae5033c681bf1fddf01d23a2a52a63`, so its pinned Citus evidence remains applicable. The fresh ownership run verified the migration on PostgreSQL.

The fresh Community production build exited zero after compiling, collecting page data, and generating all 78 static pages. The native Node ESM regression passed again after the Community build (`node-esm-post-build.log`).

All three fresh typechecks passed after the Community build. The billing check includes the tooling tests. The default billing heap was exhausted on the first attempt, and the rerun used the larger heap below.

```sh
NODE_OPTIONS=--max-old-space-size=15000 npm run typecheck -w @alga-psa/billing
NODE_OPTIONS=--max-old-space-size=15000 npm run typecheck -w @alga-psa/shared
NODE_OPTIONS=--max-old-space-size=15000 npm run typecheck -w server -- \
  --incremental --tsBuildInfoFile .next-draft-billing/server-repair.tsbuildinfo
```

See `typecheck-billing.log`, `typecheck-shared.log`, `typecheck-server.log`, and `offline-environment.log` in the repair evidence directory.

### F012 follow-up for direct project assignment

The first repair enforced profile ownership at `3eaca5b0564aa85aa9f321b31409e5ba5d7532e8`. Its billing permission check still admitted portal users with `billing:update` and MSP users whose scope excluded the project's client. The follow-up requires a same-tenant MSP principal with `billing:update` in the write transaction and applies the shared client read and update scope to the locked project's client. The shared active-profile validator then checks non-null assignments. Clearing follows the same authorization path.

The F012 regression provisions a portal Admin for the target client and an MSP with a published `client:update` portfolio rule for a different client. Both have persisted `billing:update`. Before the fix, both principals assigned and cleared the profile and the database row changed in every case (`draft-repair/project-auth-before.log`). The regression checks the complete saved project row after each denial. The existing T017 matrix remains in the same suite. The authorization coverage pin for this action was removed.

From `server/` with the isolated PostgreSQL connection described above, run:

```sh
../node_modules/.bin/vitest run --maxWorkers=1 workItemBillingProfileOwnership contractBillingTrace taxAndUsageAuthorization mspPermission readAuthorizationCoverage.contract permissionCoverage.contract
```

All 105 tests across eight suites passed, including both F012 principals, all four T017 ownership cases, and both coverage contracts (`draft-repair/project-auth-regressions.log`). Both principal tests compare the entire project row after denied assignment and denied clearing.

Billing and incremental server typechecks passed with `NODE_OPTIONS=--max-old-space-size=15000`. The server check used `--incremental --tsBuildInfoFile .next-draft-billing/server-project-auth.tsbuildinfo`. The clean billing build and `node --no-experimental-strip-types --test scripts/tests/billing-membership-build-runtime.test.mjs` passed. These logs start with `project-auth-` in the repair evidence directory.

## Shared-ID authorization and tax rollout repair

Starting revision was `ce145966b7810fe633ab747f8e77ad753dcd9437`. All six files in the tracked plan remain part of the branch. The board plan was read in place.

- F012, F011, F019, F020. The line settings write checks `billing:update`. Hourly, usage, and bucket configuration writes check `billing:create`. They call `assertMspResourcePermission` in the writing transaction with permission bypass disabled, before the live/template branch and child access. The live path still checks client scope after locking. Default resolution prefers the live parent, and explicit template selection uses the template parent. Membership permission classification and the server-action, bulk, and REST lock paths are unchanged.
- The four shared-ID PostgreSQL cases failed against the baseline actions. The denied portal and foreign-tenant principals held the relevant persisted grants and the baseline wrote rows. The repaired tests capture both parent rows, membership and relevant configuration, check denial for each principal and target, and compare the saved state after every attempt. Successful writes by the same-tenant MSP preserve the other parent.
- The shared package's clean tsup build emits the seven declared public billing subpaths. The native Node regression checks the functions used by consumers with type stripping disabled. Each of the seven imports failed before the entry changes. The billing membership import regression remains part of package verification.
- F004, F014, F017, T010. The same creation drawer is reachable before assignment and when a default already exists. It refreshes the available tax rates on success and leaves the client association alone. The new component test failed on the baseline because the create button was unavailable with an existing default. Assigning, changing, or removing a client rate now applies the existing `client:update` permission and target-client scope through `requireBillingClient` inside the write, retaining the explicit no-bypass behavior. The PostgreSQL test covers scoped denial and successful assignment and replacement.
- F016, T009. The [rollout permissions](RELEASE_NOTES.md) distinguish `billing:read` screen access, dedicated tax mutation grants, the separate `service:update` backfill prerequisite, and per-client grants. The catalog grants the tax permissions to MSP Admin and Finance and `service:update` to MSP Admin. The backfill test checks that a tax editor's denied apply preserves the eligible catalog row and succeeds once the service grant is present.

### Baseline confirmations

The relevant main revision is `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. F015 is confirmed by the generic billing checks in `packages/billing/src/actions/taxSettingsActions.ts:437–605,978–989,1062,1154`, alongside the distinct per-client gates at lines 629 and 658. F020 is confirmed by the REST tenant locks at `server/src/lib/api/services/ContractLineService.ts:892,1036` and the removal that reads configuration directly at lines 997–1009. F024 is confirmed by the completion-only project preparation at `shared/lib/projects/projectCompletion.ts:24–54`, invoked by `packages/projects/src/models/project.ts:365,418` and `server/src/lib/api/services/ProjectService.ts:374,456`.

The partial refutation for F011 and F019 still holds at that revision. `packages/billing/src/lib/billing/contractLineMembership.ts:399–415,538–574` already locked a parent before the standalone and bulk server-action removals. The historical F013 `getClients` subpath remains refuted. `packages/billing/src/actions/usageActions.ts:645–665` ends with eligible contract lines and `packages/billing/src/components/billing-dashboard/UsageTracking.tsx:674,818` uses the shared `ClientPicker`. The ownership migration retains blob `e4629c982dae5033c681bf1fddf01d23a2a52a63` and the pinned Citus verification remains applicable.

### Prepare Human Review

Start with portal denials against both parent types under a shared ID, then create a tenant-wide rate from a client that already has a default using a rate creator without client update permission. Verify the other parent's persisted state after successful writes and both parents after denials. Run the role checklist in the release notes, including tax editing with and without the catalog backfill grant. Cover all eleven original findings across the six source cards in the walkthrough.

The first offline repair added helper instructions near the end of the local guide and missed the original sign-in paragraph. The follow-up replaced that paragraph in local `index.html` with private-terminal instructions. An exact-value scan after the edit found zero matches for either removed value across 125 local files. A second check confirmed the replacement in place and checked all three local HTML copies for embedded sign-in values. Local OCR flagged no sign-in text in 23 images and 190 frames sampled at one frame per second from five recordings. See `guide-sanitation.log` and `guide-media-scan.log` under `draft-repair/current-repair/` in the card evidence directory. Before the next capture, run the helper in a private terminal and keep its output and credentials out of committed files and evidence. Prepare Human Review owns sanitation of published copies and full visual verification of screenshots and recordings.

```sh
node ~/.alga-xo/scripts/ensure-test-login.mjs ~/alga-psa
```

Republish a sanitized walkthrough against the repair SHA, verify the running revision, and repeat the steps without displaying credentials. The guide at `http://100.92.73.110:8765/index.html` is prior-revision evidence. No live review ran during this repair.

### Fresh offline evidence

Logs are under `/home/alga/card-reviews/f26c78dd-4b84-407d-9a36-1df0384a46d6/draft-repair/current-repair/`. Tests used PostgreSQL database `test_billing_draft_repair_full` with one Vitest worker.

| Check | Passed | Log |
| --- | ---: | --- |
| Shared-ID authorization, live/template concurrency, bulk writes, REST lock sharing, true-ups, and per-seat behavior | 80 | `membership-final.log` |
| Tax settings, client helpers, usage, catalog, contract authorization, profile ownership, and billing engine | 196 | `tax-usage-ownership-final.log` |
| Unit, component, and permission coverage contracts | 93 | `unit.log` |
| Bucket action return shape and template service compatibility | 17 | `bucket-contract-final.log` |
| Native Node ESM after clean shared and billing builds | 8 | `node-esm-final.log` |

The profile and engine total includes 10 PostgreSQL work-item ownership tests and 20 PostgreSQL billing trace tests. The 93-test run includes all eight client tax permission component tests. The baseline logs are `config-before.log`, `shared-esm-before.log`, and `client-tax-before.log`. Two verification retries corrected test setup. The client assignment fixture initially seeded its own default, and the bucket unit test needed its module mock initialized before import.

The package builds used `npm run build -w @alga-psa/shared` and `npm run build -w @alga-psa/billing`. The native tests used:

```sh
env -u NODE_OPTIONS node --no-experimental-strip-types --test \
  scripts/tests/shared-billing-build-runtime.test.mjs \
  scripts/tests/billing-membership-build-runtime.test.mjs
```

The offline Community build ran through `npm run build` with `NEXT_DIST_DIR=.next-draft-billing/final-repair-ce` in a private mount namespace. It exited zero after compiling and generating all 78 static pages. The source timer and app container were active at entry and were stopped before verification. The review HTML server on port 8765 serves historical evidence independently of the app. The reconciliation condition remains in place for the offline handoff.

The shared, billing, clients, and server typechecks all exited zero. The billing command includes the tooling tests. Checks ran sequentially with `NODE_OPTIONS=--max-old-space-size=15000`. The server used `--incremental --tsBuildInfoFile .next-draft-billing/server-final-repair.tsbuildinfo`. See `typechecks.tsv` and the four `typecheck-*.log` files alongside the build logs.

## Invoice template persistence across Billing remounts (F007, F017, F018)

At `43b299d982`, Billing kept a successful assignment in its own state. Leaving the view discarded that state, so the client record supplied the old assignment when Billing reopened. A subsequent save could skip a required write.

After `setClientTemplateAsync` succeeds, Billing reports the target client and assignment to `ClientDetails`. The parent updates the invoice template field in the edited record and the snapshot used when discarding record edits. The form uses that assignment as its baseline and keeps the selection draft separate. Clearing writes SQL NULL and displays the inherited template. Other field drafts stay in place. The guarded writer still requires an in-scope MSP principal with `billing:update`.

The two `ClientDetails.headerEdit` lifecycle tests mount the real Billing form and switch views while the client parent stays mounted. Both failed on the starting implementation after a successful write. Both passed with the repair. They check Detailed → Grouped → Detailed and clear → Standard → reassign → clear, including the action calls, stored fixture values, success notifications and reloads. Neither flow invokes `updateClient`.

### Offline verification

Logs are in `/home/alga/card-reviews/f26c78dd-4b84-407d-9a36-1df0384a46d6/draft-repair/billing-remount/`. Run the Vitest checks from `server/`.

```sh
../node_modules/.bin/vitest run --maxWorkers=1 ClientDetails.headerEdit -t 'invoice template across Billing remounts'
../node_modules/.bin/vitest run --maxWorkers=1 ClientDetails.headerEdit invoiceCopyRecipientsSave BillingConfiguration BillingConfigForm TaxSettingsForm.permissions useClientUpdatePermission mspPermission clientBillingSetupBundleActions
../node_modules/.bin/vitest run --maxWorkers=1 taxAndUsageAuthorization invoiceQueries.templateResolution
```

The component and permission run passed 49 tests across ten suites. PostgreSQL ran independently using the workspace credentials on loopback and the isolated `test_billing_remount_repair` database. The 18 template authorization and resolution tests passed. T004 reads the stored value after denied clearing, authorized clearing and reassignment.

The supplemental `invoiceCopyRecipients.integration` run passed 22 of 23 cases. The settings permission assertion failed identically at `43b299d982` when rerun against the starting sources in a private mount namespace. Its permission mock targets `@alga-psa/auth`, while `assertMspPermission` calls the shared authorization kernel. See `postgres.log` and `invoice-copy-db-baseline.log`.

The typechecks passed sequentially with `NODE_OPTIONS=--max-old-space-size=15000`. Run `npm run typecheck -w <workspace>` for each of `@alga-psa/clients`, `@alga-psa/shared` and `@alga-psa/billing`. The server command was `npm run typecheck -w server -- --incremental --tsBuildInfoFile .next-draft-billing/server-billing-remount.tsbuildinfo`.

The offline Community build passed with `NEXT_DIST_DIR=.next-draft-billing/billing-remount-ce npm run build` in a private mount namespace with an empty directory bound over `secrets/tenants`. It generated all 78 static pages. The app container and user source timer were stopped before the repair and stayed stopped during verification.

Migration freshness passed for both existing migrations against `origin/main` at `6673599a80`. Run `check-migration-freshness.mjs --repo /home/alga/alga-psa --base origin/main --head HEAD` with Node using the checker and lint module from that main revision. The branch predates the checker. The board plan hashes matched and `git diff --check` passed.

Start human review with a billing editor who lacks `client:update`. Save Grouped from Detailed, leave Billing and reopen it without reloading, then save Detailed and reload. Repeat by clearing the override and checking that Standard remains the inherited template. Live browser verification belongs to Prepare Human Review.
