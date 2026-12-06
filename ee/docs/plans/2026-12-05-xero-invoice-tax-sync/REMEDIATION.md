# Remediation — invoices previously exported to Xero with zero tax

This is an operator-consented, per-invoice procedure. Nothing here is automated
and nothing runs in bulk. Do not mass re-export or mass-edit historical
invoices: an incorrect run can duplicate Xero drafts or silently change posted
financial records.

## Identify affected invoices

An invoice is a candidate when all of the following are true:

- `invoices.tax_source = 'external'` (the tax was imported from Xero), and
- the imported tax is zero (`external_tax_imports.imported_external_tax = 0`
  for its latest successful import), and
- at least one line is intended taxable but has no internal rate
  (`invoice_charges.tax_treatment = 'taxable'`, or legacy
  `tax_treatment IS NULL AND is_taxable = TRUE`), and
- the line's Xero result has tax code `NONE`, and
- a client tax region and a realm-scoped Xero tax-code mapping now exist for
  that region.

Suggested read-only query (adjust to your tenant; never run as a mutation):

```sql
SELECT i.invoice_id, i.invoice_number, i.total_amount, t.imported_external_tax
FROM invoices i
JOIN external_tax_imports t
  ON t.tenant = i.tenant AND t.invoice_id = i.invoice_id
WHERE i.tenant = :tenant
  AND i.tax_source = 'external'
  AND t.imported_external_tax = 0
ORDER BY t.imported_at DESC;
```

Then inspect the candidate's lines and its Xero tax type before changing
anything.

## Safe targeted repair

Choose one path per invoice, after a human confirms the invoice and its Xero
draft:

1. **Targeted re-export (preferred while the Xero document is still a draft).**
   Fix the tax-code mapping first, then use *Sync Now* / the normal re-export
   action on that one invoice. The adapter updates the existing mapped Xero
   draft (same `InvoiceID`) rather than creating a second one, Xero recalculates
   tax, and the immediate tax import replaces Alga's zero tax only after a valid
   import. Verify: one Xero invoice, nonzero tax, one new `external_tax_imports`
   success row.
2. **Targeted tax refresh (when a later Xero tax edit already exists).** If the
   Xero draft already carries the correct tax and only Alga is stale, the next
   scheduled inbound poll will classify a tax-only change and refresh Alga once.
   If it does not (for example the invoice was already marked drift before this
   release), use the drift re-export action for that invoice.

Do not:

- run a bulk re-export across historical or posted invoices;
- delete or recreate the Xero invoice to "force" a refresh;
- edit `invoices`/`invoice_charges`/`external_tax_imports` by hand;
- mark a line non-taxable merely to clear the error when it should be taxed.

## After repair

Confirm, for each repaired invoice:

- exactly one mapped Xero document exists (`tenant_external_entity_mappings`);
- Alga tax and total match the Xero document;
- the latest `external_tax_imports` row is `success` with the expected tax;
- the mapping baseline (`exported_total`, `sync_token`, `line_baseline`) was
  refreshed, so the next poll does not re-import the same change.
