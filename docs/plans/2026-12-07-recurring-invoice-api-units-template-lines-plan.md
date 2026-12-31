# Implementation Plan: Recurring Invoice API Auth Context, Invoice Line Unit Preservation, and Contract Template Line Alignment

**Card:** `079bcb56-2d5b-4fb5-9d66-1b2ed7e27e66`
**PSA Ticket:** `alga-2026-0003453` (`d6d84003-d211-4aab-bd57-9471ae3223db`, Techsquad)

---

## Problem

Techsquad reported four billing/template issues in PSA ticket `alga-2026-0003453` while automating billing with n8n and Ingram Micro:

1. **Recurring invoice preview and generation fail for service-principal API keys (`500 INTERNAL_ERROR`).**
   `POST /api/v1/invoices/generate` (`server/src/app/api/v1/invoices/generate/route.ts:10-12`) and `POST /api/v1/invoices/preview` (`server/src/app/api/v1/invoices/preview/route.ts:10-12`) delegate to `ApiInvoiceController.generateRecurringInvoice` (`server/src/lib/api/controllers/ApiInvoiceController.ts:183-206`) and `ApiInvoiceController.previewRecurringInvoice` (`:239-262`). Both methods call `runWithTenant(apiRequest.context.tenant, ...)` (`:190`, `:246`) instead of `this.runWithApiKeyContext(apiRequest, ...)`. Downstream, `InvoiceService.generateRecurringInvoice` (`server/src/lib/api/services/InvoiceService.ts:2496-2510`) calls `generateInvoiceForSelectionInput` (`packages/billing/src/actions/invoiceGeneration.ts:3471`) and `InvoiceService.generatePreview` (`server/src/lib/api/services/InvoiceService.ts:2734-2742`) calls `previewInvoiceForSelectionInput` (`packages/billing/src/actions/invoiceGeneration.ts:3111`). Both actions are wrapped with `withAuth` (`packages/auth/src/lib/withAuth.ts:152-183`), which calls `getCurrentUserWithRevocationCheck` (`packages/auth/src/lib/getCurrentUser.ts:130+`, `resolveCurrentUser` `:31-46`). Without `runWithApiKeyUser` (established by `ApiBaseController.runWithApiKeyContext` at `server/src/lib/api/controllers/ApiBaseController.ts:111-114`), `getApiKeyUserOverride()` is `undefined`, so `withAuth` falls back to `getSession()` (null for API keys) and fails authentication instead of carrying the authenticated service-principal (or `X-Alga-Act-As` effective) caller.

2. **Replacing invoice items via `PUT /api/v1/invoices/{id}` drops `unit_code` and `unit_label`.**
   `InvoiceService.update` (`server/src/lib/api/services/InvoiceService.ts:1037-1093`) deletes existing `invoice_charges` rows and calls `this.createInvoiceLineItems(id, normalizedItems, trx, context, callerProfileId)` (`:1083`). Two gaps strip unit metadata:
   - `baseInvoiceItemSchema` (`server/src/lib/api/schemas/invoiceSchemas.ts:65-92`) and `createInvoiceItemSchema` (`:99-106`, used by `updateInvoiceSchema` at `:236`) do not declare `unit_code` or `unit_label`, so Zod drops them during request validation (and OpenAPI `InvoiceUpdateBody` at `server/src/lib/api/openapi/routes/financialInvoices.ts:330-348` omits them).
   - `InvoiceService.createInvoiceLineItems` (`server/src/lib/api/services/InvoiceService.ts:3101-3172`) constructs `lineItemsData` (`:3124-3156`) without `unit_code` or `unit_label`, leaving both columns `NULL` on replaced `invoice_charges` rows even when a caller supplies `"License"` or references a `service_id` whose `service_catalog` row has a unit.

3. **Contract template line settings diverge between the template editor and the REST API.**
   - `ContractTemplateDetail` (`packages/billing/src/components/billing-dashboard/contracts/ContractTemplateDetail.tsx:550`) loads lines via `getDetailedContractLines` (`packages/billing/src/actions/contractActions.ts:413-426` -> `fetchDetailedContractLines` in `packages/billing/src/repositories/contractLineRepository.ts:149-217`), which reads `contract_template_lines` joined with `contract_template_line_fixed_config` (`enable_proration`, `billing_cycle_alignment`, `base_rate`). Template cloning (`cloneTemplateLineToContract` in `packages/billing/src/repositories/contractLineRepository.ts:845-895`) also reads `contract_template_lines` and `contract_template_line_fixed_config`.
   - Meanwhile, `ContractWizard` template creation (`packages/billing/src/actions/contractWizardActions.ts:901-945`) creates a shadow row in `contract_lines` (`is_template: true`, default `enable_proration: false`) sharing the same UUID before creating the canonical `contract_template_lines` + `contract_template_line_fixed_config` rows.
   - The REST API (`ApiContractLineController` at `server/src/lib/api/controllers/ApiContractLineController.ts` and `ContractLineService` at `server/src/lib/api/services/ContractLineService.ts:316-326, 451-473, 559-623, 772-814`) reads and writes only `contract_lines` (and `baseContractLineSchema` at `server/src/lib/api/schemas/contractLineSchemas.ts:78-123` omits `enable_proration`). There are no `/api/v1/contract-templates` endpoints (`server/src/app/api/v1/contract-line-templates` hits legacy `plan_templates` at `ContractLineService.ts:2314-2412`). Consequently, `GET/PUT /api/v1/contract-lines/{id}` (and `/fixed-config`) against a template line ID reads/writes the stale shadow `contract_lines` row (`enable_proration: false`) and never reaches `contract_template_lines` or the template editor.
   - In addition, `ContractTemplateDetail.tsx` (`:602-618`, `:2282-2340`) currently drops `enable_proration` when building `TemplateContractLine` and neither displays nor edits `enable_proration` in `ContractLineEditDialog.tsx`, and the sibling `getDetailedContractLines` in `packages/billing/src/actions/contractLineMappingActions.ts:563-591` omits `tfc.enable_proration` and `tfc.billing_cycle_alignment`.
   - Separately, Techsquad reported a server error loading the contract template detail page (`"Template detail page doesn't load. The contract template detail page shows a server error (on the template-lines call)."`), which lacks the affected template ID, error text, and timestamp in `alga-2026-0003453` and must be diagnosed separately once those details arrive.

---

## Decisions

1. **Finding 1 — Propagate API-key and service-principal caller context via `runWithApiKeyContext` + explicit context permission checks.**
   - Wrap `ApiInvoiceController.generateRecurringInvoice` and `ApiInvoiceController.previewRecurringInvoice` in `this.runWithApiKeyContext(apiRequest, ...)` (`ApiBaseController.ts:111-114`, matching `ApiInvoiceController.duplicate` at `:953`). That establishes `runWithApiKeyUser(apiRequest.context.user, ...)` + `runWithTenant(apiRequest.context.tenant, ...)`, so `withAuth` resolves the authenticated service principal (or `X-Alga-Act-As` effective internal user) without needing an interactive session.
   - Preserve tenant boundaries and permission checks, including `X-Alga-Act-As` dual-principal intersection (`hasApiContextPermission` in `server/src/lib/api/middleware/apiContextPermission.ts:22-46`):
     - `generateRecurringInvoice` keeps `await this.checkPermission(apiRequest, 'create')` (or checks `create` / `generate` via `hasApiContextPermission` if a principal is granted `invoice:generate` without `invoice:create` — keep `this.checkPermission(apiRequest, 'create')` unless `invoice:generate` alone must be accepted, and document the choice; note `roleGrants.cjs` / `catalog.cjs` grants both `invoice:create` and `invoice:generate` to Finance/Admin).
     - `previewRecurringInvoice` currently checks `this.checkPermission(apiRequest, 'read')` (`ApiInvoiceController.ts:248`), whereas `previewInvoiceForSelectionInput` (`invoiceGeneration.ts:3121`) enforces `hasPermission(user, 'invoice', 'create') || hasPermission(user, 'invoice', 'generate')` and catches that error into `{ success: false, error: 'Permission denied: Cannot preview invoices' }` (which would otherwise return HTTP 200!). Enforce `invoice:create` or `invoice:generate` via `hasApiContextPermission` at the controller/preview gate (alongside `read` or replacing `'read'` with `create || generate` check) AND map permission denial from `previewInvoiceForSelectionInput` to `ForbiddenError` (403) in `InvoiceService.generatePreview`, so neither a `read`-only caller nor an `X-Alga-Act-As` principal lacking `invoice:create`/`invoice:generate` can bypass principal-side permission intersection or receive HTTP 200 on denial.

2. **Finding 2 — Support and resolve `unit_code` and `unit_label` in invoice item schemas and `InvoiceService.createInvoiceLineItems`.**
   - Add `unit_code` (validated with `isUnitOfMeasureCode` when non-null, `.nullable().optional()`) and `unit_label` (`.string().trim().min(1).max(128).nullable().optional()`) to `baseInvoiceItemSchema` (`server/src/lib/api/schemas/invoiceSchemas.ts:65-92`) so both `createInvoiceItemSchema` (used by `POST /api/v1/invoices` and `PUT /api/v1/invoices/{id}`) and `invoiceItemResponseSchema` accept and expose them. Mirror both fields in `InvoiceUpdateBody` (`server/src/lib/api/openapi/routes/financialInvoices.ts:330-348`).
   - In `InvoiceService.createInvoiceLineItems` (`server/src/lib/api/services/InvoiceService.ts:3101-3159`), batch-load `service_catalog` (`service_id`, `unit_code`, `unit_of_measure`) for any `service_id` values present in `lineItems` (scoped by `context.tenant`).
   - Resolve unit metadata per item using `resolveUnitOfMeasure` (`packages/core/src/lib/unitOfMeasure.ts:143-154`) with **caller-supplied unit taking precedence over catalog fallback** (so replacing a line with `unit_label: "License"` preserves `"License"` even if the linked catalog service says `"Each"`):
     - If `item.unit_code` or `item.unit_label?.trim()` is supplied: resolve `{ code: item.unit_code, label: item.unit_label }` as the primary `UnitSource` (`resolveUnitOfMeasure({ catalog: callerSource })`), preserving the caller's label (e.g. `"License"`) and deriving/keeping the UN/CEFACT code (`"C62"` when only `"License"` is given, or keeping an explicit valid `unit_code`, or deriving the standard label when only `unit_code` is given).
     - Else if `item.service_id` resolves a `service_catalog` row with `unit_code` or `unit_of_measure`: resolve `{ code: service.unit_code, label: service.unit_of_measure }`.
     - Else (neither caller unit nor catalog unit): resolve default unit `resolveUnitOfMeasure({ fallback: 'C62' })` (`unit_code: 'C62'`, `unit_label: 'Each'`), matching `manualChargeUnit` (`packages/billing/src/services/invoiceService.ts:599-608`). (If a caller explicitly sends both `unit_code: null` and `unit_label: null` with no `service_id`, also resolve cleanly or persist `null` consistently; prefer defaulting via `resolveUnitOfMeasure` unless explicitly cleared, or preserving `null` only if `service_id` is absent and both were explicitly `null` — pick one deterministic rule and test it.)

3. **Finding 3 — Establish ONE supported REST API path for contract template lines and unify template-line settings with the editor.**
   - **Canonical supported REST API path for template lines:**
     - `GET /api/v1/contract-templates` (list `contract_templates`)
     - `GET /api/v1/contract-templates/{templateId}` (get template + its lines from `contract_template_lines` + `contract_template_line_fixed_config`)
     - `GET /api/v1/contract-templates/{templateId}/lines/{templateLineId}`
     - `PUT / PATCH /api/v1/contract-templates/{templateId}/lines/{templateLineId}` (the **sole** supported REST endpoint for editing template lines).
   - **Shared canonical read/write contract for template lines (API + template editor):**
     - Back both the new `/api/v1/contract-templates/...` endpoints and the UI template editor (`ContractTemplateDetail` via `getDetailedContractLines`, `updateContractLine`, `updateContractLineRate`) with a shared template-line read/write module operating strictly on `contract_template_lines` + `contract_template_line_fixed_config` (never `contract_lines`!).
     - Editable template-line fields exposed uniformly: `template_line_name` (and accepted alias `contract_line_name` or canonical `template_line_name` in schema), `billing_frequency`, `billing_timing`, `cadence_owner`, `custom_rate`, `base_rate` (on `contract_template_line_fixed_config` for `Fixed` lines, synchronized cleanly with `custom_rate` per `fetchDetailedContractLines` semantics), `enable_proration`, `billing_cycle_alignment` (normalized through `resolveRecurringAuthoringPolicy` and `resolveBillingCycleAlignmentForCompatibility`), `invoice_line_description`, `invoice_line_subtitle`, `minimum_billable_time`, `round_up_to_nearest`, `is_active`.
     - Update `ContractTemplateDetail.tsx` (`TemplateContractLine`, `loadTemplate`, card rendering, and `ContractLineEditDialog.tsx` + `TemplateServicesManager.handleSaveRate`) so `enable_proration` (for `Fixed` lines) is carried from `getDetailedContractLines`, displayed on the template detail page, and editable through the UI — ensuring API edits and editor edits read and write the exact same `contract_template_lines` + `contract_template_line_fixed_config` state.
     - Also align `packages/billing/src/actions/contractLineMappingActions.ts:563-604` (`getDetailedContractLines`, template branch) so its projection includes `tfc.enable_proration` and `tfc.billing_cycle_alignment` alongside `contractLineRepository.ts:183-184`.
   - **Isolate `/api/v1/contract-lines/*` strictly to non-template `contract_lines`:**
     - `ContractLineService` (`getByIdWithOptions`, `listWithOptions`, `update`, `updatePlan`, `getFixedPlanConfig`, `upsertFixedPlanConfig`, `getExistingPlan`) must only serve live/standalone `contract_lines` rows (`is_template` false/null and not a shadow row for `contract_template_lines`).
     - If a caller targets a `template_line_id` (or shadow `contract_lines` row with `is_template = true` / matching `contract_template_lines`) through `/api/v1/contract-lines/{id}` or `/api/v1/contract-lines/{id}/fixed-config`, refuse it (`404` or `409 ConflictError` directing the caller to `/api/v1/contract-templates/{templateId}/lines/{templateLineId}`) rather than reading/mutating a stale shadow row.
     - Editing a cloned live contract line on `/api/v1/contract-lines/{id}` (or `/fixed-config`) writes only `contract_lines` and leaves `contract_template_lines` and `contract_template_line_fixed_config` untouched.
     - Also stop `ContractWizard` template creation (`packages/billing/src/actions/contractWizardActions.ts:901-945`) from needing/leaving stale shadow rows, or ensure `contract_template_lines` is clearly authoritative (avoid breaking `createContractTemplateFromWizard` if existing tests inspect `contract_lines`; if removing the shadow `ContractLine.create` breaks existing tests, keep scope focused on gating `ContractLineService` against `is_template = true` / `contract_template_lines` IDs and note any cleanup).
   - **Template detail-page server error:** Kept out of speculative code changes until `alga-2026-0003453` supplies the affected template ID/name, timestamp, and server error message.

---

## Changes per finding

### Finding 1: Recurring invoice preview & generation auth context

1. **`server/src/lib/api/controllers/ApiInvoiceController.ts`**
   - **`generateRecurringInvoice`** (`:183-206`):
     - Replace `runWithTenant(apiRequest.context.tenant, async () => {` (`:190`) with `this.runWithApiKeyContext(apiRequest, async () => {`.
     - Keep `await this.checkPermission(apiRequest, 'create');` (`:192`) (or accept `invoice:create` / `invoice:generate` via `hasApiContextPermission` while keeping `permissionCatalog.contract.test.ts` compliant — verify whether `checkPermission(apiRequest, 'create')` suffices or if `invoice:generate`-only principals also call this route).
   - **`previewRecurringInvoice`** (`:239-262`):
     - Replace `runWithTenant(apiRequest.context.tenant, async () => {` (`:246`) with `this.runWithApiKeyContext(apiRequest, async () => {`.
     - Enforce `hasApiContextPermission(apiRequest.context, 'invoice', 'create', knex) || hasApiContextPermission(apiRequest.context, 'invoice', 'generate', knex)` (in addition to or replacing `'read'` at `:248`) so `X-Alga-Act-As` checks the intersection of both the delegating principal and the effective internal user against the same permissions `previewInvoiceForSelectionInput` requires.
2. **`server/src/lib/api/services/InvoiceService.ts`**
   - **`generatePreview`** (`:2734-2742`):
     - Inspect the `PreviewInvoiceResponse` returned by `previewInvoiceForSelectionInput` (`:2737-2741`). If `result.success === false` and `result.error?.startsWith('Permission denied:')`, throw `ForbiddenError(result.error)` instead of returning HTTP 200 with `{ success: false }`.
   - **`generateRecurringInvoice`** (`:2496-2510`):
     - Already delegates to `generateInvoiceForSelectionInput(selectorInput)` (`:2500`) and translates returned `{ permissionError }` / thrown permission errors via `throwReturnedActionError` (`:211-216`) / `throwRecurringInvoiceApiError` (`:125-186`) to `ForbiddenError` (403). Verify `service.user` / `X-Alga-Act-As` propagates through `runWithApiKeyUser` -> `withAuth` -> `generateInvoiceForNormalizedSelectionInputs` (`packages/billing/src/actions/invoiceGeneration.ts:3517`).

### Finding 2: Preserve `unit_code` and `unit_label` on invoice item replacement

1. **`server/src/lib/api/schemas/invoiceSchemas.ts`**
   - **`baseInvoiceItemSchema`** (`:65-92`):
     - Add `unit_code: z.string().refine(isUnitOfMeasureCode, 'Unknown unit of measure code').nullable().optional()` (importing `isUnitOfMeasureCode` from `@alga-psa/core/unitOfMeasure`, matching `serviceSchemas.ts:3,47`).
     - Add `unit_label: z.string().trim().min(1).max(128).nullable().optional()`.
     - Because `createInvoiceItemSchema` (`:99-106`), `updateInvoiceSchema` (`:236`), and `invoiceItemResponseSchema` (`:133-140`) derive from `baseInvoiceItemSchema`, both create, replacement (`PUT /api/v1/invoices/{id}`), and response validation accept and surface `unit_code` and `unit_label`.
2. **`server/src/lib/api/openapi/routes/financialInvoices.ts`**
   - **`InvoiceUpdateBody` / `invoiceUpdateShape.items`** (`:330-348`):
     - Add `unit_code` (`zOpenApi.string().nullable().optional()`) and `unit_label` (`zOpenApi.string().nullable().optional()`) to the `items` element schema so OpenAPI / API registry documentation stays aligned with `updateInvoiceSchema`.
3. **`server/src/lib/api/services/InvoiceService.ts`**
   - **`createInvoiceLineItems`** (`:3101-3172`):
     - Import `resolveUnitOfMeasure` from `@alga-psa/core/unitOfMeasure`.
     - Before mapping `lineItems` (`:3124`), collect distinct non-empty `item.service_id` values and query `tenantDb(trx, context.tenant).table('service_catalog').whereIn('service_id', serviceIds).select('service_id', 'unit_code', 'unit_of_measure')` into a `Map`.
     - For each item in `lineItems.map(...)` (`:3124-3156`), compute `{ unit_code, unit_label }` using caller-supplied values first (`item.unit_code` / `item.unit_label`), then `service_catalog` fallback, then `C62` / `Each` default via `resolveUnitOfMeasure`, and include `unit_code` and `unit_label` in the inserted `invoice_charges` object (`:3128-3155`).

### Finding 3: One supported REST API path for template lines & editor/API alignment

1. **Shared template-line read/write service/helper (`packages/billing/src/repositories/contractLineRepository.ts` & `packages/billing/src/lib/billing/contractLineUpdate.ts`)**
   - **`packages/billing/src/repositories/contractLineRepository.ts`**:
     - Extract/add canonical template-line query & update helpers operating strictly on `contract_templates`, `contract_template_lines`, and `contract_template_line_fixed_config` (reusing `fetchDetailedContractLines` projection at `:158-216`, `resolveRecurringAuthoringPolicy`, and `resolveBillingCycleAlignmentForCompatibility`).
     - Ensure `Fixed` template-line reads return `enable_proration`, `billing_cycle_alignment`, `base_rate` / `custom_rate`, `billing_timing`, `cadence_owner`, `billing_frequency`, `invoice_line_description`, `invoice_line_subtitle`, `display_order`, `is_active`, and `Hourly` lines return `minimum_billable_time`, `round_up_to_nearest`.
     - Ensure `Fixed` template-line writes upsert `contract_template_line_fixed_config` (`enable_proration`, `billing_cycle_alignment`, and `base_rate` when updated) in lockstep with `contract_template_lines` (`custom_rate`, `billing_timing`, `cadence_owner`, `billing_frequency`, `template_line_name`, `invoice_line_description`, `invoice_line_subtitle`, `minimum_billable_time`, `round_up_to_nearest`, `is_active`).
   - **`packages/billing/src/lib/billing/contractLineUpdate.ts`** (`updateContractLineInTransaction`, `:190-255`):
     - Extend the `existingTemplateLine` branch (`:199-255`) so `enable_proration` and `billing_cycle_alignment` (and `custom_rate` when supplied) are validated via `resolveRecurringAuthoringPolicy` / `resolveBillingCycleAlignmentForCompatibility` and persisted to `contract_template_line_fixed_config` for `Fixed` template lines, returning `enable_proration` and `billing_cycle_alignment` on the returned line object.
   - **`packages/billing/src/actions/contractLineMappingActions.ts`** (`getDetailedContractLines`, `:563-604`):
     - Add `'tfc.enable_proration as template_enable_proration'` and `'tfc.billing_cycle_alignment as template_billing_cycle_alignment'` to the template-line select (`:569-590`) and project `enable_proration` / `billing_cycle_alignment` so both `getDetailedContractLines` implementations agree.
2. **UI template editor (`ContractTemplateDetail.tsx` & `ContractLineEditDialog.tsx`)**
   - **`packages/billing/src/components/billing-dashboard/contracts/ContractTemplateDetail.tsx`**:
     - Add `enable_proration?: boolean` and `billing_cycle_alignment?: 'start' | 'end' | 'prorated'` to `TemplateContractLine` (`:157-174`) and `DetailedContractLineRow` (`:176-184`), and carry them in `loadTemplate` (`:602-618`).
     - Display the proration state on `Fixed` template lines in `TemplateServicesManager` (`:2228-2296`) and Template Composition (`:1896-1924`).
     - Extend `TemplateServicesManager.handleSaveRate` (`:2177-2208`) and `ContractLineEditDialog` (`packages/billing/src/components/billing-dashboard/contracts/ContractLineEditDialog.tsx:18-274`) so `enable_proration` can be toggled for `Fixed` template lines (calling `updateContractLine(contractLineId, { invoice_line_subtitle, enable_proration })` or consolidating template-line fields cleanly) and immediately reloads/reflects API edits.
3. **REST API schemas, service, controller, routes, product registry, and OpenAPI**
   - **`server/src/lib/api/schemas/contractLineSchemas.ts`**:
     - Add `updateContractTemplateLineSchema` (accepting `template_line_name` / `contract_line_name`, `billing_frequency`, `billing_timing`, `cadence_owner`, `custom_rate`, `base_rate`, `enable_proration`, `billing_cycle_alignment`, `invoice_line_description`, `invoice_line_subtitle`, `minimum_billable_time`, `round_up_to_nearest`, `is_active`, with strict/validated types) and template-line response schemas.
   - **`server/src/lib/api/services/ContractLineService.ts`**:
     - Add template methods: `listContractTemplates`, `getContractTemplate` (reading `contract_templates` + `fetchDetailedContractLines` / template lines), `getContractTemplateLine`, `updateContractTemplateLine` (delegating to the shared template-line helper so API and editor use the exact same rules and tables).
     - Guard existing live contract-line methods (`getExistingPlan` `:2863`, `getByIdWithOptions` `:451`, `listWithOptions` `:377`, `update` `:559`, `updatePlan` `:628`, `getFixedPlanConfig` `:772`, `upsertFixedPlanConfig` `:784`): exclude `contract_lines.is_template = true` rows from `listWithOptions`, and when `id` matches `is_template = true` or exists in `contract_template_lines`, reject `/api/v1/contract-lines/{id}*` with a `ConflictError`/`NotFoundError` pointing to `/api/v1/contract-templates/{templateId}/lines/{templateLineId}`. Keep `update` / `upsertFixedPlanConfig` on live `contract_lines` strictly isolated from `contract_template_lines`.
   - **`server/src/lib/api/controllers/ApiContractLineController.ts`**:
     - Add `listContractTemplates()`, `getContractTemplate()`, `getContractTemplateLine()`, `updateContractTemplateLine()` wrapped with `this.requireBillingPermission(context, 'read' | 'update')` (matching `getContract` / `updateContract` at `:588-629`).
   - **Next.js App Router endpoints (`server/src/app/api/v1/contract-templates/...`)**:
     - `server/src/app/api/v1/contract-templates/route.ts` (`GET`)
     - `server/src/app/api/v1/contract-templates/[templateId]/route.ts` (`GET`)
     - `server/src/app/api/v1/contract-templates/[templateId]/lines/[templateLineId]/route.ts` (`GET`, `PUT`, `PATCH`)
     - All wrapped with `withApiKeyRouteAuth` (matching `server/src/app/api/v1/contracts/[contractId]/route.ts:12-54`).
   - **`server/src/lib/productSurfaceRegistry.ts`** (`:362-363`):
     - Register `'/api/v1/contract-templates'` in the `psa` API route prefixes alongside `'/api/v1/contracts'` and `'/api/v1/contract-lines'`.
   - **`server/src/lib/api/openapi/routes/quotesContractsV1.ts`** (or `contractLines.ts`):
     - Register the new `/api/v1/contract-templates*` routes and schemas for OpenAPI completeness.

*(Note: All three fixes live in CE/shared PSA API and billing layers because recurring invoicing, invoice items, and contract templates are CE features; no Pro-only `ee/` gating applies.)*

---

## Tests

1. **Finding 1 — Recurring invoice API with service-principal keys (integration + unit):**
   - Integration test against real Postgres (`TestContext`) exercising `ApiInvoiceController.previewRecurringInvoice()` and `ApiInvoiceController.generateRecurringInvoice()` (via real `buildAuthenticatedApiContext` + `ApiBaseController.authenticate` / `runWithApiKeyContext` or full request invocation with a real `service` user + `service_principals` row + API key in `TestContext`):
     - Authorized service-principal API key (`invoice:create` + `invoice:generate` + `invoice:read`) previews (`200`, `success: true`) and generates (`201`) a draft/finalized invoice for a valid monthly contract window with **no interactive NextAuth session**.
     - Service-principal API key without `invoice:create`/`invoice:generate` (e.g., `invoice:read` only, or `X-Alga-Act-As` where the principal lacks permission while the target user holds it) returns `403 FORBIDDEN` on both preview and generate.
     - Cross-tenant key / mismatched `x-tenant-id` is rejected (`401`) and never reads or generates another tenant's contract/invoice.
   - Unit test in `server/src/test/unit/api/` verifying `ApiInvoiceController.generateRecurringInvoice` and `previewRecurringInvoice` invoke `runWithApiKeyContext` (not bare `runWithTenant`) and `InvoiceService.generatePreview` maps permission failures to `ForbiddenError`.

2. **Finding 2 — Invoice item replacement round-trip (`unit_code` & `unit_label`):**
   - Extend `server/src/test/integration/api/invoiceService.replacementTotals.integration.test.ts` and `server/src/test/integration/api/invoiceService.createLineItems.integration.test.ts`:
     - **Round-trip test (`GET -> PUT -> GET` and DB verification):**
       1. Seed an invoice (or create via API) with a charge carrying `unit_label: 'License'` and `unit_code: 'C62'` (and a second line linked to a `service_catalog` row with `unit_of_measure: 'License'`, `unit_code: 'C62'`).
       2. Read the invoice via `GET /api/v1/invoices/{id}` (or `service.getById`), verify `invoice_charges[0]` contains `unit_code` and `unit_label: 'License'`.
       3. Submit `PUT /api/v1/invoices/{id}` with replacement `items` carrying `unit_label: 'License'` (both with `unit_code: 'C62'` and with `unit_code` omitted to test label->code derivation) and a `service_id`-only line omitting unit fields.
       4. Verify `200` response `invoice_charges`, direct `invoice_charges` DB rows, and a subsequent `GET /api/v1/invoices/{id}` all preserve `unit_label: 'License'` and `unit_code: 'C62'` (and catalog unit for the `service_id`-only line).
   - Schema validation test in `server/src/test/unit/api/` confirming `updateInvoiceSchema` / `createInvoiceSchema` preserve `unit_code` and `unit_label` and reject unknown UN/CEFACT `unit_code` values (`400`).

3. **Finding 3 — Contract template line API + editor parity & contract isolation:**
   - Integration test against real Postgres (`TestContext`) creating a contract template (via `createContractTemplateFromWizard` or seeding `contract_templates` + `contract_template_lines` + `contract_template_line_fixed_config` plus a twin shadow `contract_lines` row with `is_template: true` and `enable_proration: false`):
     - `PUT /api/v1/contract-templates/{templateId}/lines/{templateLineId}` updates `enable_proration` (e.g. `false -> true`), `billing_timing`, `custom_rate` / `base_rate`, `invoice_line_description`, `invoice_line_subtitle`, etc.
     - Verify `GET /api/v1/contract-templates/{templateId}/lines/{templateLineId}` and `getDetailedContractLines(templateId)` (used by `ContractTemplateDetail`) both return `enable_proration: true` and the updated fields.
     - Verify calling `GET/PUT /api/v1/contract-lines/{templateLineId}` (or `/fixed-config`) is refused cleanly and does not silently mutate a shadow row.
     - Clone the template line onto a client-owned contract (`addContractLine` / `POST /api/v1/contracts/{contractId}/contract-lines`), edit the cloned live contract line via `PUT /api/v1/contract-lines/{clonedLineId}` and `PUT /api/v1/contract-lines/{clonedLineId}/fixed-config` (changing `enable_proration`, `billing_timing`, `custom_rate`), and verify the live contract line updates while `contract_template_lines`, `contract_template_line_fixed_config`, and `GET /api/v1/contract-templates/{templateId}/lines/{templateLineId}` remain intact.
   - Component/UI test in `packages/billing/src/components/billing-dashboard/contracts/` (extending `ContractTemplateDetail.*.test.tsx`) confirming `ContractTemplateDetail` renders `enable_proration` returned by `getDetailedContractLines` and `ContractLineEditDialog` saves `enable_proration` through to template storage.
   - Contract/inventory test run: run `apiAuthInventory.contract.test.ts`, `apiControllerProductAccessCoverage.contract.test.ts`, and `permissionCatalog.contract.test.ts` to verify the new `/api/v1/contract-templates*` routes satisfy auth, product registry, and RBAC checks.

---

## Open questions

1. **Contract template detail-page server error (`alga-2026-0003453`):**
   Ticket `alga-2026-0003453` (`d6d84003-d211-4aab-bd57-9471ae3223db`) currently contains only the initial inbound email reporting `"The contract template detail page shows a server error (on the template-lines call)"`, with no template ID/name, timestamp, or server error message/stack trace yet.
   - **Needed before diagnosing:** affected template ID or name, timestamp of last occurrence (for production log lookup), and the failing action/response details.
2. **External-link lookup failure (`GET /api/v1/tickets/by-external-link`):**
   Ticket `alga-2026-0003453` mentions `"GET /api/v1/tickets/by-external-link returns an error for API keys"`, without response status/body or API key type (`user` vs `service` principal). Needs those details in follow-up before diagnosing (tracked separately per card Follow-up).
3. **`previewRecurringInvoice` permission alignment:**
   Confirm whether any existing API-key consumers rely on `invoice:read` alone to call `POST /api/v1/invoices/preview`, or whether aligning the controller preflight strictly to `invoice:create` / `invoice:generate` (already enforced inside `previewInvoiceForSelectionInput` at `invoiceGeneration.ts:3121`) is safe for all callers.

---

## Out of scope

- Diagnosing or patching the unconfirmed `ContractTemplateDetail` page server error (awaiting template ID/name, timestamp, and error details from `alga-2026-0003453`).
- Diagnosing `GET /api/v1/tickets/by-external-link` (awaiting response details and API key type).
- Manual invoice currency default (`POST /api/v1/invoices/manual` USD vs client currency) and dated mid-period quantity changes (`alga-2026-0003391` / `alga-2026-0003509`), which already have their own work.
- Legacy `plan_templates` endpoints (`/api/v1/contract-line-templates*`) and removing `ContractWizard`'s legacy twin row creation if unrelated existing wizard tests depend on it.
- Feature requests in `alga-2026-0003453` (moving/skipping service periods, Belgian VAT round-half-up, Dutch invoice line translations, per-contract invoice text).

---

## Risks

- **Breaking callers hitting `/api/v1/contract-lines/{templateLineId}`:** If any external script (like Techsquad's n8n prototype) was calling `GET/PUT /api/v1/contract-lines/{id}` with a `template_line_id` expecting a `200`, rejecting shadow template IDs on `/api/v1/contract-lines/{id}` changes behavior from "silent no-op on template editor" to an explicit `404`/`409` error directing callers to `/api/v1/contract-templates/{templateId}/lines/{templateLineId}`. This is the intended fix so stale shadow state stops misleading integrators, and should be documented clearly in the response error message and OpenAPI description.
- **Permission gate change on `POST /api/v1/invoices/preview`:** Previously `ApiInvoiceController.previewRecurringInvoice` checked `invoice:read` at the controller and then `previewInvoiceForSelectionInput` returned HTTP 200 `{ success: false }` when `invoice:create`/`invoice:generate` was missing. Returning `403 FORBIDDEN` when `invoice:create`/`generate` is absent fixes the `X-Alga-Act-As` intersection gap and surfaces real permission denial, but any caller relying on `invoice:read`-only keys for preview would now receive `403`.
- **Unit resolution precedence on replacement lines:** Giving caller-supplied `unit_code` / `unit_label` precedence over `service_catalog` ensures `"License"` is preserved even if the catalog row uses `"Each"`, while omitting unit fields falls back to `service_catalog` (then `C62`/`Each`). If an existing caller sends an unrecognized `unit_code` string, Zod schema validation will reject it with `400` rather than silently storing an invalid UN/CEFACT code.
- **Template `custom_rate` vs `contract_template_line_fixed_config.base_rate`:** `fetchDetailedContractLines` (`contractLineRepository.ts:193,205-210`) reads `custom_rate ?? default_rate` (`tfc.base_rate`). The template-line update path must update `contract_template_line_fixed_config.base_rate` / `enable_proration` / `billing_cycle_alignment` and `contract_template_lines.custom_rate` consistently so `Fixed` bundle rates never drift between the two columns.
