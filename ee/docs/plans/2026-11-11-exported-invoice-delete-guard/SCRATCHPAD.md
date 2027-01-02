# Scratchpad — exported-invoice-delete-guard

Found while investigating alga-2026-0002768 (orphaned service mappings). Sibling
plan: `ee/docs/plans/2026-11-11-entity-delete-external-mapping-cleanup`, which
explicitly leaves invoice mappings alone.

## Discoveries

- The QBO-only check in `deleteInvoiceWithKnex` dates from the QBO void slice
  (`ca393951ed feat(billing): voidInvoice semantics + QBO void propagation`).
  Xero, QuickBooks Desktop and the CSV adapters were added later; the shared
  guard in `invoiceExportGuards.ts` learned about them, the delete engine did
  not.
- `assertInvoiceNotExported` callers: invoice edit (`invoiceModification.ts`),
  unfinalize (twice, before and inside the transaction), tax source change
  (`taxSourceActions.ts`), REST edit (`InvoiceService.ts`).
  `invoiceAdjustmentEditability.ts` uses `findInvoiceAccountingMapping`
  directly. Delete is the only invoice mutation that bypasses it.
- `assertInvoiceNotExported` throws a plain `Error`. In the delete path,
  `toInvoiceActionError` only recognises `ExpectedInvoiceActionError`, so a
  plain Error would surface as a server error. Hence F002/F003.
- `findInvoiceAccountingMapping` counts every invoice mapping row (no
  `deleted_at` filter, no `sync_status` filter), plus delivered/posted
  `accounting_export_lines` for `quickbooks_csv`, `quickbooks_desktop`,
  `xero_csv`.
- Void propagation is QBO-only (`voidInvoiceActions.ts`,
  `InvoiceService.ts`): they look up the `quickbooks_online` mapping to void the
  remote document. For other integrations a void is local only. Out of scope.

## Production evidence (2026-11-11, read-only, identifiers stripped)

Invoice mappings in prod: 25 quickbooks_online, 5 xero, 1 quickbooks_csv.
Mappings whose invoice no longer exists:

| integration | rows | tenants | sync_status |
| --- | --- | --- | --- |
| xero | 2 | 1 | synced (remote invoice presumably still open) |
| xero | 1 | 1 | external_voided |
| quickbooks_csv | 1 | 1 | synced |
| quickbooks_online | 0 | 0 | |

Query shape:

```sql
SELECT m.integration_type, m.sync_status, count(*), count(DISTINCT m.tenant)
FROM tenant_external_entity_mappings m
WHERE m.alga_entity_type = 'invoice'
  AND NOT EXISTS (SELECT 1 FROM invoices i
                  WHERE i.tenant = m.tenant AND i.invoice_id::text = m.alga_entity_id)
GROUP BY 1, 2;
```

## Decisions

- Reuse the shared guard rather than widening the hand-rolled one: one
  definition of "exported" for every invoice mutation.
- Keep counting tombstoned mappings as exported (current QBO behaviour).
- Leave the orphaned invoice mapping rows in place.

## Implementation verification

The shared delete engine takes the tenant billing lock and the invoice row lock,
then checks export evidence before performing mutations. The accounting export
repository takes the same invoice row lock before making its reservation visible.
The delete actions and billing-cycle reversal retain the typed refusal and its
translation key. The REST route returns HTTP 409 with the refusal message.

`server/src/test/integration/exportedInvoiceDeletion.integration.test.ts`
exercises T001–T005 in process against isolated PostgreSQL.

- T001 covers live and tombstoned invoice mappings, QuickBooks Online, and
  delivered or posted file-only evidence across the supported file adapters.
  It checks tenant isolation and preserves invoice and export records.
- T002 uses the export repository to reserve an invoice in a validating batch.
  Never-exported drafts and invoices with only failed or cancelled file export
  membership can still be deleted.
- T003 checks hard delete, Drafts, and billing-cycle reversal for completed and
  in-progress exports, including the distinct translation keys.
- T004 exercises the DELETE route, verifies HTTP 409 and the response message,
  and checks payment, finalized, missing-invoice and permission responses.
  Refusals produce no deletion audit or successful-deletion notification.
- T005 voids a finalized Xero-exported invoice locally and verifies that its
  mapping persists.

The export/delete race also passed in
`server/src/test/infrastructure/accounting/invoiceVoidExportMappingConcurrency.test.ts`.
The export transaction held the invoice row lock, inserted a Xero mapping, and
committed while deletion was waiting. Deletion then returned the refusal and
kept both records.
