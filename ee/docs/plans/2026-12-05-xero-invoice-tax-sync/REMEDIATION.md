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
- at least one line is intended taxable and the Xero result for that line has
  tax code `NONE`. Intent is one of: `invoice_charges.tax_treatment =
  'taxable'`; legacy `tax_treatment IS NULL AND is_taxable = TRUE`; or the
  customer's **legacy zero-tax shape**, `tax_treatment IS NULL AND is_taxable =
  FALSE` on a line whose service has no internal tax rate (the line was
  recorded exempt only because the rate was unconfigured). The operator must
  confirm that last case line by line: ordinary export deliberately keeps such
  lines exempt, and `tax_treatment = 'non_taxable'` lines are never candidates.
  And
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

**How the steps are run.** This release adds no screen or API route for steps
3 and 4. Both are authenticated server actions (`taxSourceActions`) that run
as a signed-in user with billing-update permission, so they must be invoked
by an engineer or support person acting for that user in a controlled
session, one invoice at a time. An operator cannot run them from the
invoice screens. If operators should run the repair themselves, that needs a
follow-up UI action.

1. A human confirms the invoice and its Xero draft are the intended pair and
   that the Xero document is still a draft.
2. Fix the root cause first: the Xero tax-code mapping for the client's region.
   A line whose mapping is still missing will fail export with a message naming
   the invoice, line, service and region; that failure leaves the invoice
   untouched, not zero-taxed.
3. If the invoice has legacy zero-tax lines (`tax_treatment IS NULL AND
   is_taxable = FALSE`), run the explicit per-invoice server action
   `markLegacyInvoiceLinesTaxable(invoiceId, chargeIds)` (`taxSourceActions`),
   passing **only the charge IDs (`invoice_charges.item_id`) the operator has
   confirmed line by line** as genuinely meant to be taxed. It requires
   billing-update permission, works on draft invoices only, rejects an empty
   list, and sets `tax_treatment = 'taxable'` and `is_taxable = TRUE` on exactly
   those lines. Every ID must be a legacy, non-discount line of that invoice;
   if any is not, the whole request is rejected, naming the IDs, and nothing
   changes. Lines you did not list stay exempt. It is the only path that makes a legacy line
   taxable; ordinary export and the scheduled cycle never do.
4. On that one draft, switch the tax source back to *accounting system tax*
   with the existing per-invoice tax-source server action,
   `updateInvoiceTaxSource(invoiceId, 'pending_external')`. This is the
   explicit consent step; it is recorded by the invoice's own change history
   and requires billing-update permission. (The UI's "Use accounting system
   tax" button calls the same action but is shown only on finalized invoices
   with internal tax, so it does not appear on these drafts.)
5. The switch queues one export for that invoice. The next scheduled cycle (or
   *Sync to Xero*) updates the **same** mapped Xero draft (`InvoiceID` and line
   identities preserved), Xero recalculates tax, and Alga imports it. The
   invoice returns to `external` only after a valid import.

`xeroDelegatedTaxSync.integration.test.ts` › `F020` runs exactly this against
the Xero emulator: it seeds the production legacy state (NULL treatment,
`is_taxable = FALSE`), exports it as zero tax, then repairs it with
`markLegacyInvoiceLinesTaxable(invoiceId, [chargeId])` and `updateInvoiceTaxSource` only, followed by
one cycle. It asserts the same `InvoiceID`, no duplicate, nonzero tax in Xero
and in Alga, and that exactly one write reached Xero. `F020b` asserts the
action refuses a non-draft invoice; `F020c` repairs one of two legacy lines and
asserts the other stays exempt (`TaxType` `NONE`, row untouched); `T004d` asserts ordinary export does not
tax a legacy line.

## Not repaired here (decision, open question 4)

- **Finalized, sent, overdue, or paid invoices.** One rule applies (it is the
  same one stated under "Policy" below and enforced in
  `packages/billing/src/services/accountingSync/driftDetector.ts`):
  - *Finalized invoices the client has not received* with
    `tax_source = 'external'` get the **automatic tax-only refresh** from Xero
    when there is no credit applied, no recorded payment and no export in
    progress, and the invoice History records "Tax updated from Xero: $X → $Y".
    *Invoices the client has received* (an invoice email was logged, or the
    status is `overdue` or `open`) are filed as drift with
    `invoice_already_sent`; an operator applies the change with **Accept Xero
    tax** on the invoice (round 8; see the PRD's "Round 8 decisions").
  - They are **not eligible for the legacy-line repair** above, which is
    draft-only (`markLegacyInvoiceLinesTaxable` refuses any other status, and
    the tax-source action refuses to move a finalized invoice off external tax).
  - Paid, partially applied, partially paid, cancelled and void invoices
    (`paid`, `partially_applied`, `partially_paid`, `cancelled`, `void`,
    `voided`), and any invoice with `credit_applied > 0`, an `invoice_payments`
    row, or an export in progress, are refused: they keep their imported tax and
    the Xero change surfaces as drift. Correcting such an invoice's total is an
    accounting decision (credit note and reissue, or a Xero-side adjustment)
    that must be made by a person, not by this release.
- Invoices whose Xero document is already authorised/paid: Xero will not let
  the draft be re-priced; handle in Xero.

Do not:

- run any bulk re-export or loop the action over a list of invoices;
- delete or recreate the Xero invoice to force a refresh;
- edit `invoices`, `invoice_charges`, or `external_tax_imports` by hand;
- mark a line non-taxable merely to clear the error when it should be taxed;
- pass the ID of a genuinely exempt line (for example a tax-exempt client's
  line) to `markLegacyInvoiceLinesTaxable`.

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
- status is draft, finalized, sent, overdue, or open; the statuses paid,
  partially_applied, partially_paid, cancelled, void and voided are refused;
- the client has not received the invoice (round 8): an invoice with a logged
  invoice email (`email_sending_logs`, status sent/delivered/opened/clicked),
  or with status `overdue` or `open`, is refused as `invoice_already_sent` and
  can be applied by a person with **Accept Xero tax**, which re-checks every
  other condition here;
- no credit applied (`credit_applied > 0` refuses), no recorded payment (an
  `invoice_payments` row refuses);
- no accounting export is in progress for the invoice (`export_in_progress`);
- the change is classified tax-only against the export baseline (every line
  identity, net amount, account/item code, document number, contact, and
  status matches).

Tests: `T005b` (credit applied, payment recorded) and `T070`–`T076` (delivery
state, Accept Xero tax) in the integration suite.
