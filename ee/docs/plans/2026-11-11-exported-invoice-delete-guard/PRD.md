# PRD — Exported invoices cannot be deleted, whatever they were exported to

- Slug: `exported-invoice-delete-guard`
- Date: `2026-11-11`
- Status: Draft
- Found while investigating: alga-2026-0002768

## Summary

An invoice that has been exported to an accounting system must be voided, not
deleted: the exported document lives on in the other system's books. The
invoice delete engine enforces this only for QuickBooks Online. An invoice
exported to Xero, QuickBooks Desktop or a CSV file (QuickBooks CSV, Xero CSV)
can be hard-deleted, leaving a live remote invoice that Alga no longer knows
about.

The codebase already has the correct, integration-agnostic guard
(`assertInvoiceNotExported`), used by edit, unfinalize and tax-source changes.
The delete engine runs its own narrower copy instead. The fix is to make delete
use the shared guard, inside the delete transaction.

## Problem

`deleteInvoiceWithKnex` (`packages/billing/src/actions/invoiceModification.ts`)
starts with:

```ts
const existingMapping = await tenantScopedTable(knex, tenant, 'tenant_external_entity_mappings')
  .where({ tenant, integration_type: 'quickbooks_online', alga_entity_type: 'invoice', alga_entity_id: invoiceId })
  .first('id');
if (existingMapping) throw expectedInvoiceActionError('This invoice is synced to an accounting system — void it instead of deleting.', …);
```

1. It checks `quickbooks_online` only. Xero, QuickBooks Desktop and the CSV
   adapters are not checked.
2. It does not consult `accounting_export_lines`, which is the only evidence of
   delivery for file exports that write no provider mapping.
3. It ignores an export in progress (a `validating` batch holding the invoice).
4. It runs before the transaction and before the invoice row lock, so a
   concurrent export can land between the check and the delete.

Every invoice delete goes through this engine: `hardDeleteInvoice` (billing
cycle reversal via `billingCycleActions.ts`), `deleteDraftInvoice` (Drafts UI)
and `InvoiceService` (`DELETE /api/v1/invoices/{id}`).

`assertInvoiceNotExported` / `findInvoiceAccountingMapping`
(`packages/billing/src/services/accountingSync/invoiceExportGuards.ts`) already
cover all of this: any invoice mapping of any integration type, delivered or
posted file-export lines, and an in-progress export. They even define the
`delete` block message. Delete is the only invoice mutation that does not use
them.

Production evidence (2026-11-11, read-only, identifiers stripped): 4 invoice
mappings point at invoices that no longer exist, across 2 tenants. One tenant
deleted two Xero-exported invoices whose mappings are still `synced` (the
remote invoices are presumably still open in Xero) and later exported
replacement invoices. In the other tenant, an invoice was deleted after its
Xero copy had been voided remotely; it also had a QuickBooks CSV export. No
QuickBooks Online orphans exist, which is consistent with the guard working
for that integration alone.

## Goals

1. Deleting an invoice is refused when it has been exported through any
   accounting integration or file export, or while an export of it is in
   progress, with the existing "void it instead of deleting" message.
2. The check runs inside the delete transaction, after the invoice row is
   locked.
3. Every delete entry point (billing-cycle reversal, Drafts UI, REST) shows the
   refusal as an expected error, not a server error.

## Non-goals

- Propagating a void to Xero, QuickBooks Desktop or the CSV adapters. Void
  propagation is QuickBooks Online only today, and stays that way here. Voiding
  a non-QBO exported invoice remains a local void, which is the supported path.
- Removing or repairing the existing orphaned invoice mappings. They are the
  only record that the remote invoices exist; they stay.
- Changing which mapping rows count as "exported". The shared guard counts
  every invoice mapping row, including unlinked tombstones; that is the
  current QuickBooks Online behaviour and stays.

## Users and Primary Flows

- Billing admin reverses a billing cycle whose invoice was exported to Xero:
  the reversal is refused for that invoice with the void-instead message, as it
  already is for QuickBooks Online.
- Billing admin deletes a draft that was exported through a CSV file: refused
  the same way.
- An API client calls `DELETE /api/v1/invoices/{id}` on an exported invoice:
  gets a conflict response with the same message.
- In each case the admin can void the invoice instead.

## UX / UI Notes

No new UI. The refusal message and its i18n key
(`msp/invoicing:errors.invoice.syncedVoidInstead`) already exist.

## Requirements

### Functional Requirements

- `deleteInvoiceWithKnex` drops its QBO-only lookup and calls
  `assertInvoiceNotExported(trx, tenant, invoiceId, 'delete')` inside the
  transaction, immediately after the invoice row is locked `FOR UPDATE`.
- The exported-invoice guard raises a typed, expected error carrying the
  action's message and i18n key, so `toInvoiceActionError` returns it to the UI
  and the REST layer maps it to a conflict. The other callers (edit,
  unfinalize, tax source) keep their current messages.
- The in-progress-export refusal surfaces the same way.

### Non-functional Requirements

- No schema change and no data migration.

## Data / API / Integrations

- Reads `tenant_external_entity_mappings` (all `integration_type` values,
  `alga_entity_type = 'invoice'`) and `accounting_export_lines` /
  `accounting_export_batches`, as `findInvoiceAccountingMapping` does today.
- `DELETE /api/v1/invoices/{id}` returns a conflict for an exported invoice.
  Update its OpenAPI description if it does not already document this.

## Security / Permissions

Unchanged: `invoice:delete`.

## Rollout / Migration

Code-only. Billing-cycle reversals for tenants on Xero or file exports will
start refusing exported invoices; that is the intended behaviour and matches
QuickBooks Online.

## Open Questions

- A tenant using file exports may have exported an invoice only to a file it
  never imported. After this change it must void rather than delete. Assumed
  acceptable: Alga cannot tell whether the file was imported.

## Acceptance Criteria (Definition of Done)

- An invoice exported to Xero, QuickBooks Desktop, QuickBooks CSV or Xero CSV
  cannot be deleted through billing-cycle reversal, the Drafts UI or the REST
  API; each returns the void-instead message as an expected error.
- An invoice with an export in progress cannot be deleted.
- An invoice that was never exported deletes exactly as before.
- Voiding a Xero-exported invoice still succeeds locally and keeps its mapping.
