# Scratchpad — Billing Areas in Authorization Bundles

- Plan slug: `2026-12-31-billing-contract-area-bundle`
- Created: `2026-12-31`

## Decisions

- (2026-12-31) Narrow `billing`; never grant it. Ryan: "requiring billing in general and then narrowing with bundle is the intended way". The fence runs only after RBAC grants `billing`, so a bundle can never give billing to a role that lacks it.
- (2026-12-31) A permission-check fence, not a row filter. Contracts, contract lines and the pricing screens are not records that bundles scope per row. The constraint is enforced where the code asks `hasPermission(user, 'billing', action)`, and each guarded check names its area. `compileBundleRuleSql` treats `billing_areas` like a plain template rule, which matches `BundleAuthorizationKernelProvider.evaluateNarrowing`.
- (2026-12-31) Untagged billing checks are denied to narrowed users. Deny is the safe default for any billing surface not yet classified, including new ones added later.
- (2026-12-31) Matching rules intersect, like every other bundle narrowing. A check tagged with several areas passes when any of its areas is permitted. Shared reads (catalog, categories) are tagged with both areas.
- (2026-12-31) Aliases: `delete` falls back to an `update` fence via `matchRulesForAction`. Fence rules are filtered before alias matching, so an exact non-fence rule on the same action cannot hide an aliased fence.
- (2026-12-31) Two areas: `contracts` (templates, client contracts, contract lines) and `pricing` (service types, service categories, services, products). This is the PRICING nav group minus Tax, matching Ryan's "everything but taxes". Per-product or per-service delineation inside contracts was explicitly not required.
- (2026-12-31) `getTaxRates` is tagged `pricing`. The Services (`QuickAddService`) and Products (`ProductsManager`) tax pickers call it, so without the tag narrowed users could not save a service. Tax writes, `getTaxRatePermissions` and tax-provider settings stay untagged.
- (2026-12-31) `invoiceTemplates.getInvoiceTemplates` and `previewRecurringRevisionInvoiceImpact` are tagged `contracts`, because the contract editors call them. Invoice generation itself stays untagged.
- (2026-12-31) Main's new tax-provider `billing` checks (`taxProviderActions.ts`, `ApiTaxProviderController`) stay untagged, because tax is excluded.
- (2026-12-31) Rules are loaded per granted billing check (one query), and once per `checkMultiplePermissions` batch. No caching, so a published bundle change takes effect on the next request, like every other bundle evaluation.
- (2026-12-31) The dashboard narrowing hook is EE-only, because the bundle editor is EE-only and CE cannot create the rule. On error it falls back to "not narrowed": the server-side checks remain authoritative, so a UI fallback can only show a tab whose actions then refuse.
- (2026-12-31) The sidebar is unchanged. `billingNavigationSections` items are mostly ungated. Payments and Issue queue already hide for narrowed users because they require untagged `billing:read`.
- (2026-12-31) `hasPermission` gains a fifth `options` argument instead of a new function, so call sites change by one argument and untagged call sites compile unchanged. `hasBillingAreaPermission` (`billingAreaPermission.ts`) is the named wrapper. The constants `CONTRACTS_BILLING_AREA`, `PRICING_BILLING_AREA` and `CONTRACTS_OR_PRICING_BILLING_AREA` keep tags consistent.
- (2026-12-31) No migration. `authorization_bundle_rules` already stores `constraint_key` and a JSON `config`.

## Discoveries / Constraints

- (2026-12-31) There are three `hasPermission` copies: `packages/auth/src/lib/rbac.ts` (used by the app), `server/src/lib/auth/rbac.ts` and `packages/authorization/src/rbac.ts` (used by the kernel RBAC adapter and `quoteSelfApproval`). All three apply the fence so the result does not depend on which copy a caller imports.
- (2026-12-31) `authorization_bundle_rules.template_key` is NOT NULL, so a `billing_areas` rule still carries a relationship template. The template only affects record narrowing, and `billing` records are quotes.
- (2026-12-31) `hasPermission` evaluates users. API-key bundle rules are not visible to it, so API keys are not narrowed by `billing_areas`. The REST API's billing checks are untagged anyway.
- (2026-12-31) Most Services, Products and Service types CRUD checks the RBAC `service` resource (`serviceActions` has 16 `service` checks). Technicians need `service` in their role in addition to `billing`.
- (2026-12-31) `serviceRateTierActions` is reached only from the unmounted `service-config/ServiceConfigurationPanel`. It stays untagged.
- (2026-12-31) Test seam: tests that replace `@alga-psa/authorization/bundles/service` with a factory mock and then reach a real billing `hasPermission` need a `loadBillingAreaRulesForUser` export. `bundleSimulatorAction.test.ts` was the only such unit test; its mock now returns no rules. The other 70 files that mock the module either mock RBAC too or never check `billing`.
- (2026-12-31) The old "`packages/auth` tests cannot resolve `@alga-psa/db`" limitation was environmental (broken `node_modules` junctions). `packages/auth/src/lib/rbac.test.ts` runs again and now covers the fence in the app's RBAC copy.
- (2026-12-31) `packages/auth/src/lib/preCheckDeletion.test.ts` fails to load on this machine with "Cannot find package '@alga-psa/db/tenantTableManifest'". It fails identically on origin/main `74077b0fd3`.
- (2026-12-31) The full `ee/server` typecheck runs out of memory at 8 GB on this machine. The touched EE files were typechecked through a scoped tsconfig, which found and fixed a missing `billingAreas` default in `PolicyManagement.updateRuleDraft`.

## Validation (2026-12-31, Windows, no local Postgres)

- Typecheck: `packages/authorization`, `packages/auth` and `packages/billing` have 0 errors. The touched `ee/server` files (`PolicyManagement.tsx`, `authorizationBundleActions.ts`) and `server/src/lib/auth/rbac.ts` have 0 errors with scoped tsconfigs.
- `node scripts/validate-translations.cjs` passes: 11 locales, 0 errors, 0 warnings. The pseudo-locales were regenerated and were already in sync.
- `packages/authorization`: `billingAreaFence` and `rbac.hasPermission`, 27/27.
- `packages/auth`: `rbac.test.ts`, 6/6, including 3 billing-area cases (no rule leaves results unchanged; no lookup without a grant; narrowing with one rule load per batch).
- `packages/billing`:
  - `billingTabsConfig.billingAreas` and `useBillingAreaAccess`, 8/8
  - the renewals permission wiring fix
  - The broad run covered every test file that references a touched billing source. The package config matched 192 files: 185 passed and 7 failed, with 1306 of 1323 tests passing. The `src/**` tests that run under the server config passed 65/65 files and 557/557 tests.
  - Serial re-run of the dashboard guards and the new tests: 6/6 files, 27/27 tests.
- `server`: authorization unit tests (`bundleManagement.contract`, `bundleManagementPermissions`, `authorizationBundleActionsTenantScoped.contract`, `policyResourceSections`, `bundleSimulatorAction`, `cePolicyManagement.placeholder`), 27/27.
- ESLint on the 53 changed TypeScript files: 0 errors. All 417 warnings are on lines this plan does not touch.
- The 17 billing failures that remain on this machine are not regressions:
  - 15 fail the same way on origin/main: CRLF-sensitive source-string assertions under `core.autocrlf=true`, and a repo-walk timeout.
  - The other 2 are `billingDashboardPaymentsGuard` timing out under parallel load. That file passes when run serially.

  Across the wider triage, other files that also fail on main fail because of a Windows path separator, a child-process timezone harness and an adapter-selection timeout.
