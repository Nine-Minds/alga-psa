# Remediation — invoices previously exported to Xero with zero tax (F020)

This is an operator-consented, **one invoice at a time** procedure that uses an
action which already exists in the product. Nothing here is automated, nothing
runs in bulk, and no existing record is changed by deploying this release. The
release adds no script and no bulk action; do not write one.

## Why a plain "Sync to Xero" does not repair these invoices

An invoice that was exported as `NoTax` and imported at zero tax has
`invoices.tax_source = 'external'`. Re-exporting an `external` invoice runs in
the *import-pending* mode: Alga sends the tax it already holds (zero) and Xero
keeps zero. The repair must therefore put the invoice back into the delegated
state first, so Xero calculates the tax again. The legacy mapping also has no
`line_baseline`, so the scheduled tax-only refresh cannot classify a later Xero
edit as tax-only; it would be filed as drift (by design: unknown baseline is
treated as material).

## Identify candidates (read-only)

An invoice is a candidate only when **all** are true:

- `invoices.status = 'draft'` (see "Not repaired here" for anything else), and
- `invoices.tax_source = 'external'` and its latest successful
  `external_tax_imports.imported_external_tax = 0`, and
- at least one line is intended taxable — `invoice_charges.tax_treatment =
  'taxable'`, or legacy `tax_treatment IS NULL AND is_taxable = TRUE` — and the
  Xero result for that line has tax code `NONE`, and
- the client's tax region now has a realm-scoped Xero tax-code mapping (the
  configuration fault that caused the zero tax has been fixed), and
- the invoice has no payments and no applied credit.

```sql
-- Read-only. Never run as a mutation.
SELECT i.invoice_id, i.invoice_number, i.status, i.total_amount, t.imported_external_tax
FROM invoices i
JOIN external_tax_imports t
  ON t.tenant = i.tenant AND t.invoice_id = i.invoice_id AND t.import_status = 'success'
WHERE i.tenant = :tenant
  AND i.status = 'draft'
  AND i.tax_source = 'external'
  AND t.imported_external_tax = 0
ORDER BY t.imported_at DESC;
```

## Targeted repair (per invoice, with consent)

1. A human confirms the invoice and its Xero draft are the intended pair and
   that the Xero document is still a draft.
2. Fix the root cause first: the Xero tax-code mapping for the client's region
   (or the line's explicit taxable treatment). A line whose mapping is still
   missing will fail export with a message naming the line and the mapping; that
   failure leaves the invoice untouched, not zero-taxed.
3. On that one draft, switch the tax source back to *accounting system tax*
   (the existing per-invoice tax-source action, `updateInvoiceTaxSource(
   invoiceId, 'pending_external')`, the same one behind "Use accounting system
   tax"). This is the explicit consent step; it is recorded by the invoice's own
   change history and requires billing-update permission.
4. The switch queues one export for that invoice. The next scheduled cycle (or
   *Sync to Xero*) updates the **same** mapped Xero draft (`InvoiceID` and line
   identities preserved), Xero recalculates tax, and Alga imports it. The
   invoice returns to `external` only after a valid import.

`xeroDelegatedTaxSync.integration.test.ts` › `F020` runs exactly this against
the Xero emulator: a zero-tax export, the per-invoice switch, then one cycle.
It asserts the same `InvoiceID`, no duplicate, nonzero tax in Xero and in Alga,
and that exactly one write reached Xero.

## Not repaired here (decision, open question 4)

- **Finalized, sent, overdue, or paid invoices.** The tax-source action refuses
  to move a finalized invoice off external tax, and the automatic tax-only
  refresh (below) refuses any invoice with credit applied, payments recorded,
  a terminal status, or an export in flight. Such invoices keep their
  imported tax and the change surfaces as drift. Correcting a posted invoice's
  total is an accounting decision (credit note and reissue, or a Xero-side
  adjustment) that must be made by a person, not by this release.
- Invoices whose Xero document is already authorised/paid: Xero will not let
  the draft be re-priced; handle in Xero.

Do not:

- run any bulk re-export or loop the action over a list of invoices;
- delete or recreate the Xero invoice to force a refresh;
- edit `invoices`, `invoice_charges`, or `external_tax_imports` by hand;
- mark a line non-taxable merely to clear the error when it should be taxed.

## After repair

For each repaired invoice confirm:

- exactly one mapped Xero document exists (`tenant_external_entity_mappings`);
- Alga tax and total match the Xero document;
- the latest `external_tax_imports` row is `success` with the expected tax;
- the mapping baseline (`exported_total`, `sync_token`, `line_baseline`) was
  refreshed, so the next poll does not re-import the same change.

## Policy: when a later tax-only Xero edit is applied (open question 3)

The scheduled tax-only refresh updates Alga **only** when all hold; otherwise
the change is filed as drift (mapping `drift`, exception raised, the reason
recorded as `tax_refresh_refused_reason`) and Alga amounts are not touched:

- `tax_source = 'external'` (a pending import goes through the import path);
- status is draft, finalized, sent, overdue, or open — not paid, partially
  paid, cancelled, or void;
- no credit applied (`credit_applied = 0`) and no recorded payment
  (`invoice_payments`);
- no accounting export is in progress for the invoice;
- the change is classified tax-only against the export baseline (every line
  identity, net amount, account/item code, document number, contact, and
  status matches).

Tests: `T005b` (credit applied, payment recorded) in the integration suite.
