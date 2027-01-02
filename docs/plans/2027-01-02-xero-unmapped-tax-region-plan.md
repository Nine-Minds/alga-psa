# Plan — Xero tax mapping: surface unmapped tax regions in settings and invoice sync errors

## Problem Statement

When a tenant has active Alga tax regions that lack a Xero tax-code mapping (for example, `DEFAULT` is mapped while additional active regions such as `US-CA` or `US-NY` remain unmapped), operators have no advance visibility in Xero integration settings and receive unclear or incomplete feedback during invoice export:

1. **Settings UI gap:** `getTaxRegions` (`packages/integrations/src/actions/taxRegionActions.ts`) returns all rows without exposing `is_active` onto the module options in `createTaxCodeModule` (`packages/integrations/src/components/xero/xeroLiveMappingModules.ts`). Neither `XeroLiveMappingManager`, `AccountingMappingManager`, nor `AccountingMappingModuleView` detects or warns about active Alga tax regions lacking a Xero `tax_code` mapping in the connected organisation. Because `XeroLiveMappingManager` defaults to the `Items / services` tab, operators see no gap indicator at all unless they inspect every mapping manually.
2. **Pre-export validation & error persistence gap:**
   - `AccountingExportValidation.ensureMappingsForBatch` (`packages/billing/src/services/accountingExportValidation.ts`) only validates `missing_tax_mapping` for QuickBooks (`quickbooks_online`, `quickbooks_csv`, `quickbooks_desktop`) on non-delegated invoices, skipping `adapterType === 'xero'` completely.
   - Delegated Xero exports (`tax_source` in `['pending_external', 'external']`) only fail later inside `XeroAdapter.transform` (`packages/billing/src/adapters/accounting/xeroAdapter.ts`) with `AppError('XERO_TAX_TYPE_UNRESOLVED', ...)`. Because `AccountingExportService.persistAdapterFailure` requires `details.errors[]` and `AccountingExportRepository.failExecution` requires `details.validationErrors[]`, throwing from `transform()` persists **zero** `accounting_export_errors` rows for manual batches and bypasses `ACCOUNTING_EXPORT_VALIDATION_FAILED` handling in `drainExportInvoiceOps` (`packages/billing/src/services/accountingSync/accountingSyncCycleService.ts`).
   - Non-delegated (`tax_source = 'internal'`) finalized Xero invoices with an unmapped `charge.tax_region` are not validated in either `AccountingExportValidation` or `XeroAdapter.transform`, allowing lines to serialize with `TaxType: undefined`.
3. **Invoice sync status & UI display gap:**
   - `getInvoiceSyncStatuses` (`packages/billing/src/actions/accountingSyncActions.ts`) only queries `accounting_sync_operations` for `operation = 'export_invoice'` and `status IN ('pending', 'in_progress', 'skipped')` — omitting `'failed'`, `'export_credit_memo'`, and open `accounting_export_errors` from manual export batches — and exposes no structured error code or unmapped tax-region list.
   - `InvoicePreviewPanel` (`packages/billing/src/components/billing-dashboard/invoicing/InvoicePreviewPanel.tsx`) displays raw error text without a navigation link to Xero tax-code mapping settings, and `useInvoiceSyncStatuses` has no refresh trigger after clicking **Sync to Xero**.

## Overlap Check (`pl-0c68529e-S13` and Existing Accounting Error Handling)

- **`pl-0c68529e-S13`:** No overlap. References to `S13` / `pl-0c68529e` in the repository cover unrelated workstreams (Entra shared directory mappings, marketplace profitability, and AlgaPay features).
- **Existing accounting export error handling:** Direct overlap and reuse:
  - Reuse `accounting_export_errors` code `'missing_tax_mapping'` and `ACCOUNTING_EXPORT_VALIDATION_FAILED` in `AccountingExportValidation.ensureMappingsForBatch` + `AccountingExportService.executeReservedBatch` + `AccountingExportRepository.failExecution`.
  - Preserve the existing `XERO_TAX_TYPE_UNRESOLVED` error-message invariants in `XeroAdapter.transform` (must include invoice number, line description, service name, and tax-region code, and must never expose raw `service_id` UUIDs) as defense-in-depth.
  - Reuse `AccountingMappingEntityOption.active` (`packages/integrations/src/components/accounting-mappings/types.ts`) and `CustomTabs` `ReactNode` tab labels (`packages/ui/src/components/CustomTabs.tsx`) for the settings warning UI.

---

## Design & Implementation Plan

### 1. Shared Unmapped Tax-Region Detection Helper & Data Contract

#### Files
- **New:** `packages/integrations/src/components/xero/xeroTaxMappingGaps.ts`
- **Modify:** `packages/integrations/src/actions/taxRegionActions.ts`
- **Modify:** `packages/integrations/src/components/xero/xeroLiveMappingModules.ts`
- **Modify:** `packages/integrations/src/components/accounting-mappings/types.ts`
- **Modify:** `packages/integrations/src/components/accounting-mappings/AccountingMappingDialog.tsx`

#### Helper & Contract
1. **Preserve `is_active` through tax-region loading (`taxRegionActions.ts` & `xeroLiveMappingModules.ts`):**
   - Keep `getTaxRegions` returning all `ITaxRegion` rows ordered by `region_name` ascending (so existing mappings referencing deactivated tax regions continue to resolve `algaName` in the table).
   - In `createTaxCodeModule` (`xeroLiveMappingModules.ts`), update `mapAlga` to populate:
     ```ts
     mapAlga: (region) => ({
       id: region.region_code,
       name: region.region_name ?? region.region_code,
       active: Boolean(region.is_active),
       code: region.region_code,
       baseName: region.region_name ?? region.region_code,
     })
     ```
   - In `AccountingMappingDialog.tsx`, when `algaEntities` carry `active === false`, exclude inactive entities in add mode (unless editing an existing mapping for that entity) and suffix `(Inactive)` in the picker/table when `entity.active === false` (matching the existing `payment_term` archived-entity UX in `AccountingMappingModuleView.tsx`).
2. **Pure detection helper (`xeroTaxMappingGaps.ts`):**
   - Export `UnmappedTaxRegion`:
     ```ts
     export interface UnmappedTaxRegion {
       regionCode: string;
       regionName: string;
     }
     ```
   - Export `findUnmappedActiveTaxRegions(algaEntities, mappings)`:
     - Builds a `Set<string>` of mapped `alga_entity_id` values from `mappings` where `!mapping.deleted_at` and `Boolean(mapping.external_entity_id?.trim())`.
     - Filters `algaEntities` to entries with `entity.active === true` whose `entity.id` is not in the mapped set.
     - Returns `UnmappedTaxRegion[]` (`{ regionCode: entity.id, regionName: entity.baseName ?? entity.name }`), preserving deterministic sort order.
   - Export `formatTaxRegionDisplayLabel(regionCode, regionName)` (used consistently in warnings and formatting: returns `"{regionName} ({regionCode})"` when `regionName` differs from `regionCode`, else `regionCode`).

---

### 2. Xero Tax-Code Mapping Settings UI Warning State

#### Files
- **Modify:** `packages/integrations/src/components/accounting-mappings/types.ts`
- **Modify:** `packages/integrations/src/components/accounting-mappings/AccountingMappingModuleView.tsx`
- **Modify:** `packages/integrations/src/components/accounting-mappings/AccountingMappingManager.tsx`
- **Modify:** `packages/integrations/src/components/xero/XeroLiveMappingManager.tsx`
- **Modify:** `packages/integrations/src/components/xero/xeroLiveMappingModules.ts`

#### Behaviour
1. **Declarative module configuration (`types.ts` & `xeroLiveMappingModules.ts`):**
   - Add an optional `unmappedActiveWarning` config on `AccountingMappingModule`:
     ```ts
     unmappedActiveWarning?: {
       alertId: string;
       title: (count: number) => string;
       description: (regions: Array<{ id: string; name: string }>) => string;
       actionLabel?: string;
     };
     ```
   - Configure `unmappedActiveWarning` on `createTaxCodeModule` (`id: 'xero-live-tax-code-mappings'`) in `xeroLiveMappingModules.ts`. Other modules (`qbo`, `xero_csv`, `qbo_csv`, `qbd`, Xero services/discounts) leave it undefined and are unaffected.
2. **In-tab warning banner & immediate clear (`AccountingMappingModuleView.tsx`):**
   - Derive `unmappedActiveEntities` via `useMemo` from `algaOptions` and `mappings` using `findUnmappedActiveTaxRegions` (only when `module.unmappedActiveWarning` is set).
   - When `unmappedActiveEntities.length > 0`, render `<Alert id={module.unmappedActiveWarning.alertId} variant="warning">` directly above `<SettingsList>`:
     - `<AlertTitle>` states the count of unmapped active tax regions.
     - `<AlertDescription>` lists each unmapped active region (`formatTaxRegionDisplayLabel`) and explains that draft and finalized Xero invoice exports referencing them will fail validation.
     - Include an inline action button: when not in `bulkMode`, clicking it either opens the bulk grid (`setBulkMode(true)`, which defaults its filter to `'unmapped'`) or opens the add-mapping dialog when only one region is unmapped (pre-selecting or focusing the unmapped region).
   - Because `AccountingMappingModuleView` already awaits `loadData()` after `handleCreateOrUpdate`, `handleBulkSave` (`finally`), and `handleDelete`, `mappings` refreshes immediately and `unmappedActiveEntities` drops to `[]`, clearing the warning banner without a page reload. Deleting a mapping re-triggers the warning immediately.
3. **Cross-tab visibility on `Tax codes` tab (`AccountingMappingManager.tsx` & `XeroLiveMappingManager.tsx`):**
   - Add an optional `onUnmappedActiveCountChange?: (moduleId: string, count: number) => void` callback from `AccountingMappingModuleView` to `AccountingMappingManager` (invoked whenever `unmappedActiveEntities` changes after load/save/delete).
   - `AccountingMappingManager` stores `unmappedCountsByModule` in state and, when `count > 0` for a module, renders:
     - A warning `<Badge variant="warning">` on the `Tax codes` tab trigger (`id` preserved, `TabContent.label` accepts `ReactNode`).
     - Optionally a concise top-level warning `<Alert variant="warning" id="xero-mapping-unmapped-tax-regions-summary">` in `XeroLiveMappingManager` / `AccountingMappingManager` when the active tab is not `xero-live-tax-code-mappings`, with a button that switches directly to `xero-live-tax-code-mappings` and updates the URL (`xeroMappingTab=xero-live-tax-code-mappings`).

---

### 3. Invoice-Scoped Pre-Export Validation Error Persistence & Display

#### Files
- **Modify:** `packages/billing/src/services/accountingExportValidation.ts`
- **Modify:** `packages/billing/src/adapters/accounting/xeroAdapter.ts`
- **Modify:** `packages/billing/src/services/accountingExportService.ts`
- **Modify:** `packages/billing/src/services/accountingSync/accountingSyncCycleService.ts`
- **Modify:** `packages/billing/src/actions/accountingSyncActions.ts`
- **Modify:** `packages/billing/src/components/invoices/useInvoiceSyncStatuses.ts`
- **Modify:** `packages/billing/src/components/billing-dashboard/invoicing/InvoicePreviewPanel.tsx`
- **Modify:** `packages/billing/src/components/billing-dashboard/accounting/AccountingExportsTab.tsx`

#### 3A. Pre-Export Validation (`accountingExportValidation.ts` & `xeroAdapter.ts`)
1. **Validate Xero tax-code mappings in `AccountingExportValidation.ensureMappingsForBatch`:**
   - Extend `invoice_charges` projection to include `tax_treatment` and `external_tax_code`; extend `clients` lookup to include `region_code` when `adapterType === 'xero'`; and load `tax_regions` (`region_code`, `region_name`) for any referenced regions.
   - For `adapterType === 'xero'`, evaluate every non-skipped line (`!missingNetAmountLineIds.has(line.line_id)`):
     - **Skip non-taxable / exempt lines** using the exact rule in `XeroAdapter.transform`:
       - `charge.is_discount` (inherits donor line tax type),
       - `charge.tax_treatment === 'non_taxable'`,
       - legacy exempt on delegated invoices (`!charge.tax_treatment && !charge.is_discount && charge.is_taxable === false`),
       - non-taxable on internal-tax invoices (`!invoiceDelegatesTax && charge.is_taxable === false`).
     - **Determine effective tax region** (matching `xeroAdapter.ts:601-603`):
       - When `invoiceDelegatesTax` (`tax_source === 'pending_external' || tax_source === 'external'`): `effectiveRegion = charge.tax_region ?? clientRegionCode ?? null`.
       - When `!invoiceDelegatesTax` (`internal` or null): `effectiveRegion = charge.tax_region ?? null`.
     - **Check if a Xero tax type resolves:**
       - `confirmedExternalTaxType = invoiceDelegatesTax ? null : safeString(charge.external_tax_code)`
       - `lineTaxType = safeString(line.mapping_resolution?.taxType)`
       - `serviceTaxType = safeString(resolvedServiceMapping?.metadata?.taxType)`
       - `taxMapping = effectiveRegion ? await resolver.resolveTaxCodeMapping({ tenantId: tenant, adapterType: 'xero', taxRegionId: effectiveRegion, targetRealm: batch.target_realm }) : null`
       - `resolvedTaxType = confirmedExternalTaxType ?? lineTaxType ?? safeString(taxMapping?.external_entity_id) ?? serviceTaxType`
       - Note on precedence: when `effectiveRegion` is set and `taxMapping` is null and neither `confirmedExternalTaxType`, `lineTaxType`, nor `serviceTaxType` is present (and the line is taxable), fail validation with `code: 'missing_tax_mapping'`. Also, for delegated lines where `effectiveRegion` is null and no `resolvedTaxType` exists, fail validation with `code: 'missing_tax_mapping'` (unresolved tax configuration).
     - **Persist invoice-scoped error (`repo.addError`):**
       - Look up `invoice_number` (from `invoices` projection) and `region_name` (from `tax_regions`).
       - Build a clear, invoice-scoped message that preserves all existing contract invariants (invoice number, line description, service name, region code, and no raw `service_id` UUID) and directs the user to Xero tax-code mappings:
         - With `effectiveRegion`:
           `Invoice ${invoiceLabel} line "${lineLabel}"${servicePart} cannot be exported to Xero: tax region ${regionLabel} is not mapped to a Xero tax type. Map it in Settings → Integrations → Accounting → Xero → Tax codes, or mark the line explicitly non-taxable.`
         - Without `effectiveRegion` (delegated taxable line with no region/service tax type):
           `Invoice ${invoiceLabel} line "${lineLabel}"${servicePart} cannot be taxed by Xero: no tax region or Xero tax type is configured. Assign a tax region or map it in Settings → Integrations → Accounting → Xero → Tax codes, or mark the line explicitly non-taxable.`
       - Attach allowlisted structured metadata on `accounting_export_errors.metadata`:
         ```json
         {
           "adapter_type": "xero",
           "target_realm": "<connectionId>",
           "invoice_id": "<invoiceId>",
           "invoice_number": "<invoiceNumber>",
           "invoice_charge_id": "<chargeId>",
           "service_id": "<serviceId|null>",
           "service_name": "<serviceName|null>",
           "tax_region": "<regionCode|null>",
           "tax_region_name": "<regionName|null>"
         }
         ```
   - Because `AccountingExportService.executeReservedBatch` checks `openValidationErrors.length > 0`, throws `ACCOUNTING_EXPORT_VALIDATION_FAILED` with `details.validationErrors`, and `AccountingExportService.executeBatch` passes those `validationErrors` into `repository.failExecution(batchId, executionId, message, validationErrors)`, the `accounting_export_errors` rows and metadata survive transaction rollback on **both** manual and scheduled batches for **both** draft and finalized invoices.
2. **Keep `XeroAdapter.transform` fail-closed defense-in-depth (`xeroAdapter.ts`):**
   - Retain the `XERO_TAX_TYPE_UNRESOLVED` guard in `xeroAdapter.ts` (and align its wording with the Xero tax-code settings guidance) in case `adapter.transform()` is called directly in unit/adapter tests without `AccountingExportValidation`.
   - In `AccountingExportService.executeReservedBatch` (`catch` block), if `adapter.transform` throws an `AppError` carrying `details.invoiceId` / `details.taxRegion` (without `details.errors[]`), convert it into a `validationErrors` entry so `failExecution` still persists an `accounting_export_errors` row instead of dropping it.

#### 3B. Invoice-Scoped Sync Operation & Status Persistence (`accountingSyncCycleService.ts` & `accountingSyncActions.ts`)
1. **Per-invoice error scoping in `drainExportInvoiceOps` (`accountingSyncCycleService.ts`):**
   - Currently, if a scheduled batch fails validation (`ACCOUNTING_EXPORT_VALIDATION_FAILED`), `drainExportInvoiceOps` assigns the batch-wide `error.message` to every `op` in `pending`.
   - Update the `isValidationFailure` branch to group `validationErrors` by `metadata?.invoice_id` (falling back to the batch-level `message` only when per-invoice metadata is absent):
     - For each `op` in `pending`, if `validationErrors` contains errors for `op.alga_entity_id`, compute `opMessage = formatValidationFailureMessage(invoiceErrors)` and `opDetails = invoiceErrors.map(...)`.
     - If `validationErrors` is non-empty with `invoice_id` metadata and `op.alga_entity_id` has **no** validation errors (an innocent sibling invoice in the same batch), record a clean retryable message (`Batch validation failed on another invoice in this cycle; queued for retry`) without filing a false validation exception against the healthy invoice.
   - Keep `deps.ops.markFailed(deps.tenantId, op.op_id, opMessage)` so `status` remains `'pending'` with `attempts >= 1` and `last_error = opMessage` (allowing automatic retry once the operator maps the missing region, while filing the `accounting_sync_export_error` exception immediately on first failure).
2. **Enrich `getInvoiceSyncStatuses` (`accountingSyncActions.ts`):**
   - Expand the `accounting_sync_operations` query from `operation: 'export_invoice'` and `status IN ('pending', 'in_progress', 'skipped')` to `whereIn('operation', ['export_invoice', 'export_credit_memo'])` and `whereIn('status', ['pending', 'in_progress', 'skipped', 'failed'])`.
   - Also query open `accounting_export_errors` (via `accounting_export_lines` + `accounting_export_batches` for `adapter_type = integrationType`, `target_realm = targetRealm`, `batch.status != 'cancelled'`, `error.resolution_state = 'open'`, ordered by `error.created_at desc`) for the requested `ids`:
     - If an invoice has no `mapping` (or the latest open error belongs to a batch newer than `mapping.last_synced_at`) and no active `op` error already supplies `error`, surface `state: 'error'` and `error: latestBatchError.message`! This ensures **manual batch exports** (from `AccountingExportsTab`) surface their invoice-scoped validation errors directly on the invoice sync badge and preview panel too.
   - Add optional structured diagnostics to `InvoiceSyncStatus`:
     ```ts
     errorCode?: string | null;
     unmappedTaxRegions?: Array<{ code: string; name?: string | null }>;
     ```
     populated from open `accounting_export_errors` rows (`code === 'missing_tax_mapping'` and `metadata.tax_region` / `tax_region_name`) or when `op.last_error` matches a Xero tax-region mapping error.

#### 3C. Invoice Sync UI Display & Navigation (`useInvoiceSyncStatuses.ts`, `InvoicePreviewPanel.tsx`, `AccountingExportsTab.tsx`)
1. **Refreshable sync status (`useInvoiceSyncStatuses.ts`):**
   - Accept an optional `refreshKey?: number` parameter (or include it in `useEffect` deps) so `InvoicePreviewPanel` can increment `syncStatusRefreshKey` right after **Sync to Xero**, **Re-export**, or draft line edits.
2. **Actionable error alert with settings link (`InvoicePreviewPanel.tsx`):**
   - When `syncStatus?.state === 'error' && syncStatus.error` (persisted failure from scheduled sync, Sync Now, or manual batch) OR `syncActionFeedback?.type === 'error'` (immediate Sync Now feedback):
     - Suppress duplicate banners when `syncActionFeedback?.type === 'error'` and `syncStatus?.state === 'error'` report the same failure (prefer the refreshed `syncStatus` alert or clear `syncActionFeedback` once `syncStatus` reloads with `error`).
     - When `syncStatus?.provider === 'xero'` and (`syncStatus?.errorCode === 'missing_tax_mapping'` or `syncStatus?.unmappedTaxRegions?.length` or the error text indicates an unmapped Xero tax region/type), render:
       - Clear display of the unmapped tax region(s) and full actionable error message.
       - A direct `<Link href="/msp/settings/integrations?category=accounting&accounting_integration=xero&xeroMappingTab=xero-live-tax-code-mappings">` (`id="invoice-sync-xero-tax-mappings-link"`) labeled via i18n (`Configure Xero tax-code mappings`) so operators jump directly to Settings → Integrations → Accounting → Xero → Tax codes.
3. **`InvoiceSyncBadge.tsx` & list tabs (`DraftsTab.tsx`, `FinalizedTab.tsx`):**
   - Both tabs already render `<InvoiceSyncBadge status={syncStatus} />`, whose tooltip renders `status.error` when `state === 'error'`. With `getInvoiceSyncStatuses` returning the clear region-named error for both scheduled and manual exports (draft and finalized), the `Sync error` badge and tooltip work consistently across both tabs.
4. **`AccountingExportsTab.tsx`:**
   - In the batch detail dialog (`#accounting-exports-detail`), when `selectedBatch.adapter_type === 'xero'` and `(selectedDetail?.errors ?? []).some(e => e.resolution_state === 'open' && e.code === 'missing_tax_mapping')`, render a `<Link href="/msp/settings/integrations?category=accounting&accounting_integration=xero&xeroMappingTab=xero-live-tax-code-mappings">` (`id="accounting-exports-open-xero-tax-mappings"`) alongside batch actions.

---

### 4. Localization (i18n), Out-of-Scope Items, Risks & Test Plan

#### i18n Keys
Update all 12 locale directories (`af`, `de`, `en`, `es`, `fr`, `it`, `nl`, `pl`, `pt`, `sv`, `xx`, `yy`) under `server/public/locales/<locale>/`:
- **`msp/integrations.json`:**
  - `integrations.accounting.modules.xero.taxCodes.unmappedWarningTitle` (with `{{count}}`)
  - `integrations.accounting.modules.xero.taxCodes.unmappedWarningDescription` (with `{{regions}}`)
  - `integrations.accounting.modules.xero.taxCodes.unmappedWarningAction`
  - `integrations.accounting.modules.xero.taxCodes.unmappedTabBadge` (with `{{count}}`)
  - `integrations.accounting.modules.xero.taxCodes.unmappedTabSummary` (with `{{count}}`)
  - `integrations.accounting.modules.alga.inactiveSuffix`
- **`msp/invoicing.json`:**
  - Keep `invoicePreview.syncFeedback.failed` (`{{provider}} sync failed: {{reason}}`) unchanged so existing `InvoicePreviewPanel.providerCopy.i18n.test.ts` assertions remain valid.
  - Add `invoicePreview.syncFeedback.openXeroTaxMappings` (`"Configure Xero tax-code mappings"`) and `invoicePreview.syncFeedback.unmappedTaxRegionHint` (`"Unmapped tax region(s): {{regions}}"`).
- **`msp/billing.json`:**
  - Add `accountingExports.actions.openXeroTaxMappings` (`"Configure Xero tax-code mappings"`).

#### Out-of-Scope Items
- Adding unmapped active tax-region warning banners to non-Xero accounting modules (QuickBooks Online, QuickBooks Desktop, QuickBooks CSV, Xero CSV) — keep the `AccountingMappingModuleView` warning opt-in via `unmappedActiveWarning` so only Xero live tax-code mapping enables it here.
- Extending `assertInvoiceExportReady` (`packages/billing/src/services/accountingSync/exportReadiness.ts`) to block invoice finalization for Xero (finalization should continue to succeed so draft and finalized export validation surfaces the invoice sync error).
- Creating or editing Xero tax rates remotely via the Xero API, or modifying `tax_regions` / `taxService` rate calculation rules.

#### Risks & Mitigations
| Risk | Mitigation |
| --- | --- |
| Existing `xeroDelegatedTaxSync.integration.test.ts` (`T010`, `T004*`) or `accountingExportValidation.rules.test.ts` assertions break on message text or exemption rules. | Preserve `invoiceNumber`, line description, `service_name`, and `region_code` (and keep `service_id` UUID out of messages). Keep `non_taxable`, legacy `is_taxable === false`, and `is_discount` bypasses identical to `XeroAdapter.transform`. |
| Deactivated (`is_active = false`) tax regions trigger false warnings in settings. | Filter unmapped detection strictly on `active === true`, while retaining inactive regions in `algaEntities` so existing historical mappings keep human-readable names. |
| Transaction rollback in `AccountingExportService.withExecution` drops `accounting_export_errors`. | Emit all Xero tax validation errors inside `AccountingExportValidation.ensureMappingsForBatch` so `ACCOUNTING_EXPORT_VALIDATION_FAILED` passes `validationErrors` (with metadata) to `failExecution` outside the rolled-back transaction. |
| Mixed-invoice batches copy one invoice's tax-region error onto an unrelated invoice's `accounting_sync_operations.last_error`. | Scope `drainExportInvoiceOps` validation errors per `op.alga_entity_id` using `metadata.invoice_id`. |
| Missing locale keys break `InvoicePreviewPanel.providerCopy.i18n.test.ts` (which validates all 12 locales). | Add every new `invoicePreview.syncFeedback.*` and `integrations.*` key to all 12 locales and run the i18n test suites. |

#### Verification & Test Plan
1. **Unit tests — unmapped tax-region detection (`packages/integrations/src/components/xero/xeroTaxMappingGaps.test.ts`):**
   - When `DEFAULT` is mapped and additional active regions (`US-CA`, `US-NY`) are unmapped, `findUnmappedActiveTaxRegions` returns `US-CA` and `US-NY` in deterministic order.
   - Inactive regions (`active: false`) are excluded; tombstoned mappings (`deleted_at` set) do not count as mapped.
   - Once mappings exist for all active regions, `findUnmappedActiveTaxRegions` returns `[]`.
2. **Settings UI component tests (`packages/integrations/src/components/accounting-mappings/AccountingMappingModuleView.test.tsx`, `AccountingMappingManager.test.tsx`, `XeroLiveMappingManager.test.tsx`):**
   - Rendering `xero-live-tax-code-mappings` with `DEFAULT` mapped and `US-NY` active+unmapped displays `#xero-live-tax-code-unmapped-warning` naming `US-NY`.
   - `AccountingMappingManager` displays the unmapped-count warning badge on the `Tax codes` tab trigger even while `Items / services` is active.
   - Creating (single dialog) or bulk-saving a mapping for `US-NY` clears the warning alert and tab badge immediately without reload; deleting a mapping restores the warning.
3. **Pre-export validation & sync-cycle tests (`packages/billing/tests/accounting/accountingExportValidation.rules.test.ts`, `packages/billing/src/services/accountingSync/accountingSyncCycleService.test.ts`, `packages/billing/src/actions/accountingSyncActions.erroredOps.test.ts`):**
   - Xero draft (`pending_external`) and finalized (`internal` with `charge.tax_region`, `external`) invoices referencing an unmapped tax region produce `missing_tax_mapping` `accounting_export_errors` rows with `tax_region`, `tax_region_name`, `invoice_id`, `invoice_number`, and guidance pointing to Xero tax-code settings.
   - Explicit `non_taxable`, legacy exempt, and discount lines pass without error; mapped regions (`DEFAULT` or newly mapped region) pass validation.
   - Mixed-invoice scheduled batches attribute each validation error only to the failing invoice's `accounting_sync_operations.last_error`.
   - `getInvoiceSyncStatuses` returns `state: 'error'`, `errorCode: 'missing_tax_mapping'`, `unmappedTaxRegions`, and picks up `'failed'` ops, `'export_credit_memo'` ops, and manual batch `accounting_export_errors`.
4. **Invoice UI & i18n tests (`packages/billing/src/components/billing-dashboard/invoicing/InvoicePreviewPanel.syncFailed.test.tsx`, `InvoicePreviewPanel.syncButton.test.tsx`, `packages/billing/tests/InvoicePreviewPanel.providerCopy.i18n.test.ts`, `packages/integrations/src/components/settings/integrations/XeroIntegrationSettings.localeResources.test.tsx`):**
   - Both draft and finalized Xero invoices in `error` state display the unmapped tax region name/code and the link (`#invoice-sync-xero-tax-mappings-link`) to `/msp/settings/integrations?category=accounting&accounting_integration=xero&xeroMappingTab=xero-live-tax-code-mappings`.
   - Clicking **Sync to Xero** and receiving a validation failure updates the displayed error cleanly (without duplicate error alerts).
   - All 12 locales contain the new keys with valid interpolation tokens.
5. **DB-backed integration tests (`server/src/test/integration/accounting/xeroDelegatedTaxSync.integration.test.ts` & `validationUnmapped.integration.test.ts`):**
   - End-to-end draft delegated export and finalized invoice export with `DEFAULT` mapped and an additional active region unmapped: validation fails before any Xero API write, persists `accounting_export_errors` + `accounting_sync_operations.last_error`, and `getInvoiceSyncStatuses` returns `state: 'error'` naming the unmapped region.
   - Regression check: inserting the Xero `tax_code` mapping for the missing region clears the validation blocker and allows subsequent export validation and delivery to succeed.
