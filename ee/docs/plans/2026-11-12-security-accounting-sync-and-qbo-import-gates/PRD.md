# PRD — Require full permissions and trusted actors on accounting export, QBO import and remote mutations

- Slug: `2026-11-12-security-accounting-sync-and-qbo-import-gates`
- Date: `2026-11-12`
- Status: Draft
- Standards: `docs/AI_coding_standards.md`

## Summary

Nine security follow-up findings, raised by post-merge security reviews of earlier accounting-sync and QuickBooks Online work, share one defect class: an accounting action checks one capability (or none that match the data it touches) and then reads, writes or pushes to a remote provider on behalf of a subject whose authority was not fully established. This plan closes them together with one pattern: every accounting sync, import, export and remote-mutation entry point evaluates the complete set of permissions for every data class it reads or mutates, evaluates remote-mutate against every acting subject, binds actor attribution to the authenticated context, and resolves provider/mapping state from validated, live inputs only.

## Problem

- Export batch creation lets the caller choose `created_by`, forging batch, stored-artifact and workflow-event attribution.
- Credit application on the REST path evaluates `accounting_integrations:remote_mutate` only against the effective user, so an act-as service principal lacking it can trigger a remote money-moving enqueue.
- QBO onboarding actions gated by `catalog_read` alone return client/billing-profile directories and local plus remote invoice details that other permissions (`client:read`, `invoice:read`) govern.
- QBO item import preview exposes local service-catalog values without `service:read`; execute can update services and mappings without `service:update` / `mappings_manage`.
- Void invoice enforces the remote-mutate gate only when a QBO realm is connected, so on a Xero-connected tenant the local void commits and the remote invoice stays active with no sync operation.
- The sync-target disconnect guard trusts a client-supplied `preferredAdapterType`, so a bogus provider with a real realm bypasses an active-disconnect pause.
- External tax import still resolves an unlinked (tombstoned) invoice mapping and applies the remote tax, bypassing the explicit-relink requirement, with non-transactional writes.

## Goals

1. Every action in scope enforces all permissions for every data class it reads or mutates, before any query or remote call.
2. Remote-mutate decisions evaluate both the effective user and any acting-through principal (intersection), and are provider-neutral.
3. Export actor attribution always comes from the authenticated context; trusted system creation is a separate internal entry point.
4. Provider selection input is runtime-validated, and the disconnect guard checks the actually resolved target's provider.
5. External-tax import uses only live, correctly scoped invoice mappings, with revalidation under lock at write time.
6. Each finding is judged on evidence, then fixed with a failing-without-the-fix regression test or recorded as not real.

## Non-goals

- Redesigning the permission catalog or adding new roles (only introduce a dedicated accounting transaction-read capability if F004's alternative is chosen deliberately).
- Changing the accounting-sync state machines, provider-disconnect state machine or adapter wire formats.
- UI redesign of the onboarding wizard beyond handling a denied step gracefully if the existing UI needs it.
- Audit/observability additions beyond what already exists.

## Users and Primary Flows

- MSP users with partial accounting roles (Finance, catalog-only, custom roles) using QBO onboarding, product/service import, export batches, Sync Now, credits, void and external tax import.
- API-key and act-as service principals calling the REST equivalents.
- Expected change: callers lacking any one of the now-required permissions get the existing generic denial; fully permitted callers see no behavior change.

## Shared mechanism

1. **Complete permission set per action (F010).** A single helper evaluates a list of `resource:action` requirements, fail-closed, with the existing generic `Forbidden`/permission-error text, called at the top of each action before queries or remote calls. Reuse any existing shared RBAC helper; do not add a near-duplicate.
2. **Context-aware remote-mutate (F002, F015).** The credit engine takes a precomputed, context-aware decision (REST callers use `hasApiContextPermission`, the intersection of effective user and principal) instead of calling `hasPermission(user, ...)` itself; the browser-action path keeps checking the user. The decision stays evaluated inside the same transaction as the credit write, and the finalize `systemPolicy` bypass is untouched.
3. **Provider-neutral connected-integration predicate (F007, F012).** One tenant-level predicate built on the existing provider-neutral resolver replaces `hasConnectedQboRealm` for permission decisions in both the void action and the REST void path.
4. **Authenticated actor binding (F001, F011).** The public export DTO has no `created_by`; the REST controller binds `apiRequest.context.userId`; internal callers (worker runtime, sync cycle) use an internal entry with an explicit actor policy.
5. **Validated selection + resolved-target guard (F008).** Selection is parsed at the action boundary (adapter in `PROVIDER_TYPES`), the target is resolved once, and the disconnect state of the resolved integration's real `adapterType` is checked right before returning `ready`. The tombstoned-target lookup is kept only for validated canonical providers.
6. **Live mapping resolution + transactional revalidation (F009, F013, F014).** Tax import resolves the mapping through the live invoice-mapping repository (provider, realm, local invoice id, `deleted_at IS NULL`; reject missing/tombstoned/ambiguous), hands the validated mapping to the adapter (or adds the same predicates to adapter lookups), and performs financial writes in one transaction that locks the invoice (existing external-sync lock, respecting documented lock order) and the mapping row and revalidates liveness.

## Per-area fix approach

### Export attribution
Remove `created_by` from the public input for `createAccountingExportBatch` and the REST create route; set `createdBy` from the authenticated user. Keep `runtime.ts` / sync-cycle creation as the internal path. Check whether any UI caller sends `created_by`.

### Credit sync remote-mutate
See mechanism 2. Source: `creditActions.ts` `resolveCreditSyncEnqueueDecision`, REST callers in `InvoiceService` and `FinancialService`.

### QBO onboarding
`getCustomerMatchCandidates`: `catalog_read` + `client:read`. `getHistoricalInvoiceMatches`: `catalog_read` + `invoice:read` (or a dedicated transaction-read capability if remote access must be independently assignable). Review the other actions in the file (`getOnboardingWizardState`, mutation actions) for the same pattern and record the result in the scratchpad.

### QBO item import
Preview: `catalog_read` + `service:read`. Execute: `exports_execute` + `service:create` + `service:update` + `mappings_manage`, all before the run starts.

### Void invoice
See mechanism 3. Apply identically in the server action (fast-fail and under-lock checks) and `InvoiceService` void path. Grep other callers of the QBO-only predicate that make permission decisions.

### Sync target guard
See mechanism 5. Applies to Sync Now, queue invoice sync and drift re-export.

### External tax import
See mechanism 6. Also covers the batch and post-export-delivery callers of `importTaxForInvoice`.

## Data / API / Integrations

- No schema migration expected. Mapping tombstones already exist (`deleted_at`, `sync_status = 'unlinked'`).
- REST: export create route body shape tightens (`created_by` no longer honored); document in the API schema if one lists it.
- Provider adapters: QBO and Xero `fetchExternalInvoice` lookups change (F014).

## Security / Permissions

Required permission sets after this plan (all additive to existing checks):

| Action | Required |
| --- | --- |
| createAccountingExportBatch | exports_execute; actor = authenticated user |
| credit apply with remote ops | credit:update (existing) + remote_mutate for user AND principal |
| getCustomerMatchCandidates | catalog_read + client:read |
| getHistoricalInvoiceMatches | catalog_read + invoice:read |
| previewQboItemImport | catalog_read + service:read |
| executeQboItemImport | exports_execute + service:create + service:update + mappings_manage |
| voidInvoice | invoice:void + remote_mutate when any provider is connected |
| Sync Now / queue / drift re-export | exports_execute + valid selection + no active disconnect for the resolved provider |
| importExternalTaxForInvoice | exports_execute + live mapping |

## Risks, Rollout and Migration

- Tightened gates can break legitimate callers that hold only the old permission set (for example a Finance role without `service:update`). Check default role grants in `server/migrations/utils/permissions/catalog.cjs`; if a default role legitimately runs these flows, confirm it holds the new permissions or call that out in the PR rather than loosening the gate.
- Callers of the removed `created_by` field (UI, REST clients, tests) must be updated; the REST field is silently ignored or rejected consistently with sibling controllers.
- Transactional tax import must respect the documented lock order (invoice external-sync lock before mapping row) to avoid deadlocks with void and credit paths.
- Selection validation must not reject legitimate absent/empty selections (all fields optional).
- No data migration.

## Open Questions

- F004: add `invoice:read` or introduce a dedicated accounting transaction-read capability? Default to `invoice:read` unless remote access must be assignable independently.
- F001: should unknown body keys on the REST create route be rejected or stripped? Follow the sibling controllers' convention.

## Acceptance Criteria (Definition of Done)

- Every feature in `features.json` is either fixed with a regression test that fails without the fix, or closed as not real with concrete code evidence recorded in `SCRATCHPAD.md` (cite file:line).
- Every finding is a judgment with evidence, not proof: the implementer confirms by reading the code at the location on current main (not the review merge commit), then fixes, or records why it is not real. Features marked `verifyFirst` must be re-confirmed first.
- Each denied-path test asserts no query, remote call, write or enqueue happened.
- No tenant, customer or ticket identifiers in code comments, tests or plan notes.
- Standard components/helpers reused; no new near-duplicate permission or mapping helpers.

## Source cards

Full verbatim text is in `source-findings.md`.

| Card id | Original title | Original PR |
| --- | --- | --- |
| `1da178ed-6c1c-5e8a-a3c6-5694a41418d4` | Security: authz in createAccountingExportBatch | https://github.com/Nine-Minds/alga-psa/pull/4271 |
| `8c5b0b32-3e9e-5da6-91b7-cc9f40d08908` | Security: authz in resolveCreditSyncEnqueueDecision | https://github.com/Nine-Minds/alga-psa/pull/4076 |
| `c94b07bc-a023-53bc-8927-e5d4466cb8b0` | Security: 2 findings in qboOnboardingActions.ts | https://github.com/Nine-Minds/alga-psa/pull/4124 |
| `f435819b-4b1d-54d2-92f3-7f6392e2383d` | Security: 2 findings in qboItemImportActions.ts | https://github.com/Nine-Minds/alga-psa/pull/4031 |
| `aa32297f-deb5-5731-a343-6470072bc3f5` | Security: authz in voidInvoice | https://github.com/Nine-Minds/alga-psa/pull/4076 |
| `69157184-4641-55c9-b7a8-484346ecbcca` | Security: authz in resolveIntendedProvider | https://github.com/Nine-Minds/alga-psa/pull/4302 |
| `6406c852-b3d6-5eff-86dc-0b423a96664c` | Security: authz in importTaxForInvoice | https://github.com/Nine-Minds/alga-psa/pull/4219 |
