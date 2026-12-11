# PRD — Xero invoice draft sync and delegated tax

- Slug: `2026-12-05-xero-invoice-tax-sync`
- Date: 2026-12-05
- Status: Draft for XO implementation

## Summary

Make a Xero-connected, tax-delegating invoice complete the normal draft-to-finalization flow without a manual export or a manual tax selection in Xero. Keep the invoice sync action's provider name accurate. Reconcile later Xero tax-only changes into Alga while preserving the existing drift guard for other external edits.

## Problem and evidence

The invoice UI resolves the provider but the localized sync action is fixed to QuickBooks. Automatic accounting cycles run every 15 minutes, yet outbound invoice operations are produced only on finalization. A draft waiting for external tax cannot be finalized until tax is imported, so automatic export cannot begin that flow. Manual export works because the explicit action queues the draft and forces a cycle.

For a tax-delegated draft, the Xero adapter obtains `TaxType` from line, tax-region mapping, or service mapping metadata. A service with no Alga tax rate can produce a charge with no tax region and `is_taxable=false`, even when the client has a tax region with a Xero auto-tax mapping. The adapter then sends no `TaxType` and selects `LineAmountTypes=NoTax`. Xero calculates zero; the immediate tax import faithfully records zero and moves the invoice to `external` tax source.

A later Xero tax edit is polled as a changed invoice. The inbound path marks its total difference as drift; it does not rerun external tax import for an invoice whose tax source is already `external`. A tax-only difference can therefore remain in Xero while Alga still has zero tax.

The Xero emulator has invoice upsert and single-invoice read, but its invoice response copies supplied tax fields without calculating tax. Its vendor surface also lacks the changed-invoice list endpoint needed to exercise scheduled polling. The reproduction must use and, where necessary, extend this emulator.

## Goals

1. Show the actual accounting provider on every invoice sync action and feedback surface, including translations.
2. Automatically queue eligible tax-delegated drafts for Xero export when automatic sync is enabled; the scheduled cycle completes outbound export and the immediate tax import, then the invoice can be finalized.
3. Resolve a deliberate external tax treatment for each line, including a configured provider auto-tax type, without requiring an internal numeric tax rate. Preserve an explicit non-taxable choice.
4. Never silently export a tax-delegated invoice as `NoTax` when its tax intent or mapping is unresolved; show an actionable error instead.
5. Reconcile later tax-only Xero changes back into eligible Alga invoices, idempotently. Keep non-tax invoice changes in the drift workflow.
6. Reproduce each defect and validate the fix against the Xero emulator's wire surface and scheduled cycle, extending emulator behavior first as needed.

## Non-goals

- Automatically finalizing, posting, emailing, or approving invoices.
- Overwriting Alga line amounts, accounts, descriptions, or invoice numbers from Xero.
- Applying tax treatment to unrelated accounting providers without contract-level evidence; keep shared tax intent and eligibility logic provider neutral where it naturally belongs.
- Broad changes to Xero OAuth, payments, credit applications, or historical imports.

## Users and primary flows

An accounting operator generates a draft for a client whose tax source is external, leaves automatic sync enabled, and waits for the next scheduled cycle. The invoice is exported as a Xero draft with a valid tax treatment, Xero calculates tax, Alga imports that tax, and the operator can finalize it. The operator may still use Sync Now for an immediate attempt. If tax treatment is missing, the invoice remains actionable in Alga with a clear error and no falsely successful zero-tax import. If tax later changes in Xero, the next cycle updates only the tax-derived amounts when the rest of the document still matches Alga's export baseline. A non-tax edit remains drift for explicit resolution.

## UX / UI notes

- Sync button, drift actions, feedback, and error text must use the selected provider. Keep translation resources and interpolation consistent across supported locales.
- Surface queued, synced, tax-pending, tax-imported, and failed states truthfully. Do not call a cycle successful merely because it ran when the invoice operation failed or remains pending.
- Missing tax treatment should name the affected invoice line/service and the mapping or tax selection needed, without requiring operators to inspect raw provider payloads.

## Functional requirements

### Sync lifecycle

- Define one eligibility rule for automatic outbound invoice sync that covers finalized invoices and drafts awaiting external tax. Enqueue idempotently on the event that makes an invoice ready for tax calculation, and reconcile missed eligible drafts at a scheduled boundary if event delivery is lost. Avoid exporting partial drafts during an in-progress edit and avoid duplicate Xero invoices on retries or edits.
- Respect auto-sync enabled, connected provider/realm, invoice type, cutoff date, void/paid guards, and explicit provider selection. Manual Sync Now remains usable independently of the auto-sync switch.
- Invoices already mapped to Xero should update the same external draft when eligible content changes, with a stable line identity and safe race behavior.

### Delegated tax

- Model tax intent separately from an internal percentage. Distinguish taxable via mapped Xero type, intentionally non-taxable, and unresolved. Do not infer intentional exemption solely from a null Alga tax-rate ID.
- Resolve the configured client/line tax region and Xero tax-code mapping where applicable; honor explicit per-line non-taxable treatment. Define a predictable precedence among line choice, service settings, client region, and Xero mapping.
- For Xero-calculated tax, send `LineAmountTypes` compatible with non-`NONE` `TaxType`; omit Alga tax amounts. Fail validation when the external tax type cannot be resolved for an intended taxable line.
- Import Xero's calculated tax after successful delivery, including line tax type and amount, and transition tax state only after a valid import. Zero is valid for an explicitly non-taxable line, not proof that an unresolved taxable line was calculated.

### Later Xero changes

- When a mapped invoice using external tax changes in Xero, fetch the full invoice and classify the change using stable line identities, net amounts, document number, and tax fields. Apply only tax changes when non-tax fields match the export baseline and the invoice state permits it.
- Make tax refresh idempotent across polling overlap and retries; update invoice/charge tax, total, import history, and sync baseline consistently. Preserve payment/credit accounting and existing invoice locks.
- Retain drift for changed net amounts, lines, contact, account, number, or unsafe invoice states. Do not acknowledge those changes as a tax refresh.

## Data / API / integrations

- Relevant state: `invoices.tax_source`, `invoice_charges` tax treatment and imported external fields, `tenant_settings.accountingSync`, `accounting_sync_operations`, `accounting_sync_cycles`, Xero external mappings, export batch lines, and `external_tax_imports`.
- The Xero emulator must calculate and return tax from a modeled tax-type catalog including an automatic lookup type and `NONE`, respect `LineAmountTypes`, return `TaxAmount`, `TotalTax`, and totals, and support an out-of-band tax edit through a control action.
- Extend the emulator's changed-invoice list endpoint, `If-Modified-Since`, pagination, update timestamps, and state views sufficiently to exercise the real Xero client and scheduled cycle. Base the wire behavior on Xero's documented API and keep the emulator deterministic.
- Use the emulator to capture outbound requests and prove the TaxType/LineAmountTypes chosen by Alga. Do not replace the wire-level reproduction with source-string assertions.

## Risks and rollout

- Financial data: tax-only classification must be strict and transactionally consistent. Incorrectly treating a material edit as tax-only could overwrite an operator decision.
- Existing invoices already imported with zero tax need an explicit remediation path. Do not silently bulk re-export or alter production invoices; document how to repair them after the fix, and decide whether a safe targeted replay is possible.
- Existing clients may intentionally have non-taxable services. Preserve that intent and make missing tax configuration visible before export.
- Validate Xero behavior against the emulator and, if feasible, a live test organisation before release; do not use a customer organisation for write testing.

## Open questions for design

1. Which persisted field best distinguishes an explicit non-taxable choice from an unconfigured service with a null internal rate? Add a small data-model change if the distinction is not currently durable.
2. What event marks a generated draft ready for automatic external tax calculation, and how should subsequent edits requeue it without exporting an incomplete draft?
3. Which finalized or paid states permit later external tax correction, and what invoice balance/credit adjustments are required?
4. Should existing zero-tax external invoices be offered a targeted tax refresh or a re-export, and how is operator consent obtained for financial changes?

## Acceptance criteria

1. A Xero-connected invoice says “Sync to Xero” in the supported locales; a QuickBooks invoice still says QuickBooks.
2. With auto-sync on, a newly ready delegated-tax draft is exported by the scheduled cycle without pressing Sync Now; an auto-sync-off draft is not.
3. A configured Xero auto-tax mapping yields a non-`NoTax` export and nonzero imported tax in the emulator, even when no internal percentage is configured. An explicitly non-taxable line remains zero.
4. An unresolved taxable line fails with actionable validation; no successful zero-tax import is recorded.
5. A subsequent tax-only Xero edit is imported on a scheduled cycle exactly once; a net/line/document-number edit creates drift and does not alter Alga amounts.
6. Emulator tests first reproduce the current defects and then pass with the implementation. The emulator additions model the relevant Xero wire behavior and are tested independently.

## Round 8 decisions (captain)

### Delegated-tax behaviour is Xero only

Two capability flags in `ADAPTER_DELEGATED_TAX_CAPABILITIES`
(`packages/billing/src/adapters/accounting/registry.ts`) switch the
delegated-tax behaviour per adapter. Both are `true` only for `xero`;
QuickBooks Online, QuickBooks Desktop, QuickBooks CSV and Xero CSV are `false`.
No code checks `=== 'xero'` for this.

- `autoExportsTaxPendingDrafts` (`adapterAutoExportsTaxPendingDrafts`): a
  `draft` with `tax_source = 'pending_external'` is auto-exported by the
  event-time producer (`enqueueInvoiceAutoExport(..., { trigger: 'tax_pending' })`
  from draft generation, manual invoice creation and the tax-source switch)
  and by the scheduled reconciliation
  (`enqueueEligibleTaxPendingDraftExports`, which returns 0 before any read for
  other adapters). The finalize trigger (the default) is `main`'s rule for
  every provider: auto-sync on, not a prepayment, on or after the cutoff, a
  connected realm, and no status filter.
- `taxesUnratedDelegatedLines` (`adapterTaxesUnratedDelegatedLines`): on an
  invoice that delegates tax, a charge with no internal tax rate is persisted
  taxable and a charge without its own region takes the client's
  `region_code` first. Applied in `persistInvoiceCharges`,
  `persistFixedInvoiceCharges`, `persistProjectScheduleCharges`,
  `persistManualInvoiceCharges` (through `resolveGeneratedChargeTaxRegion` /
  `deriveGeneratedChargeTaxTreatment`) and in the editor label
  (`getDelegatedLineTaxContext` → `ManualInvoices` → `LineItem`). For every
  other adapter, and with no connection, `is_taxable`, `tax_treatment`
  (derived from `is_taxable`) and `tax_region` are what `main` stores.
- The active adapter is resolved by `resolveDelegatedChargeTaxPolicy`
  (`services/accountingSync/delegatedTaxPolicy.ts`) with the outbound-sync
  selection rules. It runs only when the invoice delegates tax, and at most
  once per transaction (memoized on the transaction object), so a generation
  or save that persists several charge families pays one resolution and an
  internal-tax invoice pays none. The `invoice.generate` hot-path budget (232)
  is unchanged.

### Tax-only refresh policy

`applyTaxOnlyRefresh` in `driftDetector.ts` applies a tax-only Xero change by
what the client has already received:

| Invoice | Behaviour |
| --- | --- |
| Draft | Refreshed automatically, as before. No History record (draft tax is provisional). |
| Finalized, not received by the client | Refreshed automatically. The invoice History shows "Tax updated from Xero: $X → $Y". |
| Received by the client (sent, overdue, open) | Not refreshed. Filed as drift with `tax_refresh_refused_reason = 'invoice_already_sent'`. The drift offers **Accept Xero tax**. |
| Paid, partially applied/paid, cancelled, void; credit applied; payment recorded; export in progress | Refused as before (drift with the existing reason). |

**The "sent" rule** (`invoiceHasReachedClient`). Alga gives every finalized
invoice the status `sent` whether or not anything was emailed
(`finalizeInvoice` derives `sent`), so the status alone cannot say the client
has the invoice. An invoice counts as received when:

- its status is `overdue` or `open`; or
- its status is `sent`/`finalized` and an invoice email to the client was
  logged: an `email_sending_logs` row with `entity_type = 'invoice'`, this
  invoice's id and status `sent`, `delivered`, `opened` or `clicked`. A
  `failed` or `bounced` send does not count. Both invoice email paths
  (`sendInvoiceEmailAction` and the invoice email job) log through
  `TenantEmailService` with that entity.

A draft is never received. Not detected: a PDF downloaded and handed over
outside Alga, or a client who only viewed the invoice in the client portal.

**The record.** The refresh writes an `invoice_tax_refreshed_external` row
through the invoice lifecycle audit (`writeInvoiceAudit` → `audit_logs`,
`details.taxChange = { adapterType, fromTax, toTax, currencyCode, source }`,
minor units) in the same transaction as the change. `InvoiceHistorySection`
shows it on the invoice. The REST `GET /api/v1/invoices/{id}/history` returns
it with `tax_change`. No new table.

**Accept Xero tax.** When the refusal is `invoice_already_sent`, the observed
lines are kept on the mapping as `metadata.pending_tax_refresh` and
`getInvoiceSyncStatuses` returns `pendingExternalTax`. The invoice preview's
drift actions then show **Accept Xero tax** (standard `Button` and
`ConfirmationDialog`, provider-aware translated copy). Confirming calls
`resolveAccountingDriftAcceptTax`, which runs the same refresh
(`acceptPendingTaxRefresh`) with every guard re-checked except the
received check, writes the same History record attributed to the user
(`source: 'accepted'`), updates the baseline and closes the drift. A payment,
credit or export that appeared after the drift was filed refuses it, and the
reason is shown. A newer Xero change replaces or clears the pending refresh.

## Release note

Under delegated tax, charges without a tax rate are sent as taxable. Mark the
client or billing profile tax-exempt to send them non-taxable.
