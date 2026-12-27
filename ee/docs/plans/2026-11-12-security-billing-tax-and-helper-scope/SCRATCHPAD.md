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
