# PR description: Preserve fixed-plan export seat quantities

A four-seat fixed-plan member allocated 55.99 previously exported as one unit.
All five adapters now export four seats at 13.9975 when the target's price
precision can reproduce the allocation. Line amounts, invoice totals, tax
amounts and codes remain unchanged. The shared expansion replaces the
Desktop-only quantity adjustment from merged PR #4341 (fe1d1de9f3).

## Precision matrix and implementation decisions

Price decimals below are in major currency units. Reconciliation subtracts the
currency's fraction digits to determine fractional minor-unit precision. Separately,
all five adapters require repriced products to preserve both the currency's
minor-unit allocation and the two-decimal **major-unit line amount**. For JPY,
600 seats at 9.3317 would produce 5599.02, so Xero exports one unit at 5599;
QuickBooks can retain 600 seats at its higher price precision. Existing quantity
reconciliation for ordinary lines remains unchanged. The two-decimal IIF and CSV
amount behavior is a conservative assumption pending the import checks below.

| Target | Price precision used | Quantity × price / line amount behavior | Evidence and limits |
| --- | --- | --- | --- |
| QuickBooks Online API | 7 decimals | Amounts have 2 decimals. The product must round to the authoritative amount; error 6070 rejects inconsistent pairs. AST may calculate the amount from price instead of trusting the supplied amount. | [Intuit AST rounding rules](https://static.developer.intuit.com/output_html/qbo/docs/workflows/calculate-sales-tax/automated-sales-tax-for-us-locales.html) document 7-decimal prices and 2-decimal amounts. [Intuit developer discussion of 6070](https://help.developer.intuit.com/s/question/0D54R0000A0ZWUQSQ4/error-code-6070-amount-is-not-equal-to-unitprice-qty) illustrates the product check. Approximately half-cent slack follows from rounding; an exact tolerance contract is not documented there. [Intuit quantity discussion](https://quickbooks.intuit.com/learn-support/en-us/reports-and-accounting/re-is-there-a-way-to-override-the-quantity-on-an-invoice-from-7/01/777547/highlight/true) shows 7-decimal quantities; this change preserves integer seat counts and does not increase the existing derived-quantity cap. |
| QuickBooks Desktop IIF | 5 decimals | The export requires the product to round to the allocated amount. Import acceptance and recalculation behavior still need verification. | [Intuit: Rate shows 5 decimal places](https://quickbooks.intuit.com/learn-support/en-us/other-questions/rate-shows-5-decimal-places/00/606769) documents the Desktop Mac rate field and discusses Windows rates. This supports the selected cap but is **not an IIF import precision guarantee**. |
| QuickBooks CSV | 7 decimals, pending verification | Our format carries both `*ItemRate` and `*ItemAmount`. Which value governs the imported line and whether 7 decimals survive remain unverified. | [Intuit invoice import guide](https://digitalasset.intuit.com/DOCUMENT/A5EA0szyV/import-invoices-quickbooks-online-guide.pdf) lists ItemQuantity, ItemRate and ItemAmount but does not specify rate precision. |
| Xero API | 4 decimals with `?unitdp=4` | LineAmount remains 2 decimals. The product must reproduce the supplied allocation after rounding. | [Xero rounding guide](https://developer.xero.com/documentation/best-practices/data-integrity/rounding/) documents the opt-in for POST/PUT invoices and 2-decimal summary amounts. [Invoice reference](https://developer.xero.com/documentation/api/accounting/invoices) defines the line amount calculation. |
| Xero CSV | 4 decimals, pending verification | Our CSV has no line-amount column: quantity × unit amount determines the net line. The importer must preserve the rate precision for totals to agree. | [Xero customer invoice import guide](https://central.xero.com/0/article/Import-customer-invoices-GL) describes UnitAmount and tax calculation but does not specify accepted unit-price precision. |

Only members identified as `pricingBasis: 'unit'` by the invoice's persisted
`bundle_presentation` component containing the detail ID receive an authoritative
seat count. Their stored pair is used when exact; otherwise the allocated amount
is divided by that quantity and rounded to the adapter's price precision. If the
product does not preserve both amounts after rounding, that line remains one
unit at its allocated amount. The target rounding interval is centered on the
rounded allocation, not the original allocation. For example, BHD 5.596 for
99 seats cannot use 0.0565: its product is 5.5935, which rounds to 5.59 instead
of the allocation's 5.60. This line falls back to one unit at 5.596. The same
check applies at Desktop's 5dp and QuickBooks' 7dp price limits. This changes
only export quantity and price; existing amount serialization stays unchanged.
Authoritative seat counts never use fractional derived quantities.
Products at either rounding boundary also fall back, with a magnitude-scaled
floating-point margin to cover calculation and serialization error. For example,
105 seats allocated 9.13 cannot use 0.087: the serialized product is 9.135 and
rounds to 9.14, even though binary minor-unit multiplication falls just below
the half-cent boundary. This line exports one unit at 9.13 instead.

Bundle-priced members retain their stored quantity/rate only when the product
exactly equals the allocation; otherwise they remain one unit. Older invoices
without a snapshot follow this same bundle/unknown rule. Current service settings
are not used to infer old invoice pricing. No migration or invoice-generation
change is needed. Non-fixed-plan quantity reconciliation is unchanged.

CSV and IIF formatting uses additional precision only for repriced lines. Xero
invoice writes request `unitdp=4`, retaining integer minor-unit line and tax
amounts. Desktop item-list PRICE uses the latest effective `service_prices` rate
in the invoice currency for allocation children (blank when absent), so an
invoice's prorated price does not become an item's default price. Future catalog
prices are excluded. The catalog's `default_rate` mirrors its primary currency
and cannot safely supply this value: a primary JPY price of 6000 and a USD price
of 4799 must produce a USD item default of 47.99, not 60.00.

Each adapter has one `*_MAX_UNIT_PRICE_DECIMALS` constant. If manual verification
fails, reduce that adapter's cap to the currency precision (2 for USD) before
shipping to make non-divisible seat allocations use the existing single-unit
fallback. Currency-relative precision is calculated at the call site, including
zero-decimal currencies such as JPY.
The arithmetic fallback protects amounts at the configured precision; it cannot
prove that an unverified importer preserves that precision. The CSV caps remain
provisional until the manual checks below pass.

## Manual verification still owed before trusting imports

No real accounting import was performed in this session. In particular, **a real
QuickBooks Desktop IIF import of a prorated seat line is still owed before this
is trusted**. These are operator checks, not pipeline or agent actions.

- Desktop IIF: import the four-seat 55.99 line, check imported quantity 4 (IIF
  QNTY -4), rate 13.9975 and amount 55.99 (IIF AMOUNT -55.99). Check that the new
  item's default price is the current catalog rate in the invoice currency, not
  13.9975 or a price from another currency (blank when no matching rate exists).
  Open and edit/save the
  invoice in QuickBooks and confirm its total does not change. Verify unchanged
  tax amounts and codes as well.
- QuickBooks CSV: check imported quantity, rate and amount per line for a
  full-period seat member, the four-seat 55.99 member, and a bundle member.
  Establish whether ItemAmount or Qty × Rate drives the stored line, whether
  precision survives import, and that opening/editing/saving the invoice does
  not change its total. Also verify the unchanged tax amounts and codes.
- Xero CSV: check imported quantity, rate and amount per line for the same three
  members; confirm the four-decimal 13.9975 unit amount is preserved and produces
  55.99. Verify tax and that opening/editing/saving the invoice does not change
  its total.

This repository PR description source includes the precision matrix and manual-import
checklist for Mission Control to use when publishing the branch. No PR is created
or pushed from this worktree; publication is outside this implementation session.

The import samples must also include JPY allocations of 5599 for 600 seats:
Xero CSV should import quantity 1 at 5599, QuickBooks CSV quantity 600 at
9.3316667, and Desktop quantity 600 at 9.33167. In each case the imported line
amount must be 5599.00 and remain unchanged after opening/editing/saving. A
6000-seat Desktop line and a 600000-seat QuickBooks CSV line must fall back to
quantity 1 at 5599. Check totals and tax for these samples too.

Include BHD 5.596 allocations with 99 seats for Xero CSV, 990 seats for Desktop,
and 99000 seats for QuickBooks CSV. These must fall back to quantity 1 at 5.596
(IIF QNTY -1), preserving the original allocation and its target-rounded 5.60
amount. Also check an eight-seat allocation at 0.6995, which can retain its
seats. Verify imported quantity, rate, amount, tax and unchanged totals after
opening/editing/saving, using the same checklists above.

## Validation

### Accounting emulator HTTP follow-up (2026-11-25)

Added 16 repeatable HTTP cases to `delegatedFixedPlanTaxExport.test.ts`, using
the existing fixed-plan fixtures and `fixedPlanSeatEmulators.testSupport.ts`.
Both real adapters run shared charge expansion and quantity reconciliation.
QBO's transformed invoice JSON is sent unchanged to its accounting emulator;
Xero's transformed payload goes through the real `XeroClientService` and Axios.
The receiving HTTP server records the actual invoice requests, including
`/Invoices?unitdp=4` for both Xero create and update. Request history confirms
successful writes and reads, and HTTP 400 responses to mismatched-line controls.

Each provider covers four seats allocated 55.99 at 13.9975, JPY 600 seats
allocated 5599 (QBO retains 600 at 9.3316667; Xero falls back to one), JPY
600000-seat fallback, 105 seats allocated 9.13 (QBO retains 105 at 0.0869524;
Xero falls back), and the analogous QBO 105000-seat rounding boundary. Every
invoice also includes a divisible full-period member and an exact bundle
member. Separate cases reuse these fixtures for non-divisible bundle pricing,
legacy invoices without snapshots, and zero tax.

Assertions inspect transmitted JSON, accepted lines, GET readback and updates
for quantity, price, amount, currency, contact, tax fields and line sums. QBO
updates retain the invoice ID and increment SyncToken. Both providers reject a
corrupted copy of the actual adapter/client payload. Xero additionally rejects
updates using the original failing pairs (600 × 9.3317 / 5599 and
105 × 0.087 / 9.13), leaving the accepted invoice unchanged.

The emulator models were inspected before adding these assertions and were
**not modified**:

- QBO wraps `billing/testing/qboSimulator`. Its create validation rounds products
  to the currency's minor units, rather than enforcing two major-unit decimals
  for every currency. It does not enforce a seven-decimal price cap. Updates
  recalculate net totals but do not validate line arithmetic or recalculate tax.
  With AST disabled, supplied `TxnTaxDetail` is preserved but omitted from
  `TotalAmt`. Tests therefore check that modeled net total separately from
  net plus preserved tax; the zero-tax case also checks a complete invoice
  total. They do not claim provider-calculated nonzero gross totals.
- Xero validates quantity × unit amount rounded to two decimals on both writes.
  It stores explicit tax fields but does not calculate `Total`, `TotalTax` or
  `SubTotal`. Tests verify the total derived from returned line amounts and tax,
  and explicitly assert that unsupported summary fields are absent. It also
  does not enforce the `unitdp` precision cap; receiving-server URL and numeric
  payload assertions verify that Alga sends the required flag and prices.

The HTTP tests exposed no product defect. Test-only fixes make the existing
query fixture execute `where(callback)` (so a contact mapping cannot masquerade
as an invoice mapping), and send QBO updates using its emulator's
`operation=update` endpoint. Prior product implementation remains unchanged.
Hosts use ephemeral ports and synthetic in-memory credentials, stop in cleanup
even on failure, and restore the Xero endpoint override. No shared credential,
database, container, browser, live vendor account or app server is used.

Validation for this follow-up: **169 tests passed across the same 13 focused
suites listed below**, including all 16 new HTTP cases. The focused HTTP suite
also passed independently (30 tests including its existing cases).
`git diff --check` passed. Code review confirmed that the existing precision
fallbacks, shared snapshot rules, Desktop catalog defaults and tax/allocation
guards remain unchanged. PR #4341's merge is an ancestor of HEAD.

These API emulator checks **do not prove native CSV/IIF import acceptance or
Desktop invoice edit/save behavior**. The three manual importer checklists
above remain owed; they are verification limits, not credential blockers.

### Earlier implementation coverage

This rounding follow-up ran 13 affected Vitest suites across two focused
invocations: all 153 tests passed. New BHD regressions cover positive and negative
allocations at each adapter price cap, loss of minor-unit precision even when
target rounding agrees, and crossing the target boundary even when minor-unit
rounding agrees. All five adapters have serialized-output coverage for fallback
and valid eight-seat repricing, with unchanged amounts and tax. The Xero client
test verifies that the in-memory provider accepts the corrected BHD payload and
rejects the original 99 × 0.0565 / 5.596 pair. QuickBooks CSV tests now inspect the
generated CSV from its in-memory file-generation step.

In-memory tests cover reconciliation (divisible/non-divisible, one seat,
large quantities, insufficient precision, JPY at target amount precision, unchanged unflagged behavior),
snapshot and legacy expansion, all five adapters' member quantities/prices,
allocation sums and tax, Desktop catalog defaults, and Xero's request URL and
four-decimal UnitAmount. The existing Xero REST contract test now expects
`/Invoices?unitdp=4`, retaining authorization and payload assertions. Regression
tests cover positive and negative half-cent boundaries at all three adapter price
caps, serialized CSV rates and API payloads, and acceptance by the in-memory Xero
provider core (which also rejects the original 105 × 0.087 / 9.13 pair).
Desktop item-default regressions cover full-period and prorated USD members
with a primary JPY catalog price, missing USD prices, zero rates, other services'
prices, and selection of the latest current rate while excluding future rates.
The existing currency scaling and delegated-tax expansion suites passed
unmodified in this run. Formatter, CSV date and service-period regression tests
also passed. This follow-up checked the committed implementation
against the approved plan and confirmed that PR #4341's merge is an ancestor of
HEAD. No app browser, database, container, shared infrastructure or CI polling was
used. The implementation diff and documentation whitespace checks passed.

Validation ran from `server` using `SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run
--config vitest.config.ts` with these explicit file filters (shown at their
current paths):

- `../packages/billing/tests/accountingExportLineQuantity.test.ts`
- `../packages/billing/tests/accounting/accountingExportChargeExpansion.seatQuantities.test.ts`
- `../packages/billing/tests/accounting/accountingExportChargeExpansion.delegatedTax.test.ts`
- `../packages/billing/tests/accounting/quickBooksDesktopAdapter.test.ts`
- `../packages/billing/tests/accounting/accountingCsv.test.ts`
- `src/test/unit/accounting/delegatedFixedPlanTaxExport.test.ts`
- `../packages/billing/src/adapters/accounting/exportCurrencyScaling.test.ts`
- `src/test/unit/accounting/xeroInvoiceMapping.test.ts`
- `../packages/integrations/src/lib/xero/xeroClientService.currency.test.ts`
- `src/test/unit/accounting/xeroClientService.spec.ts`
- `../packages/core/src/lib/formatters.test.ts`
- `../packages/billing/tests/accountingCsvAdapterDates.test.ts`
- `../packages/billing/tests/accountingExportAdapters.servicePeriods.wiring.test.ts`

CI dependency repair: the cross-package export/emulator suites and their helper
now live in `server/src/test/unit/accounting`, where the existing server Vitest
include discovers them. This keeps test consumers above billing, integrations
and the emulators in the Nx dependency graph, removing the reverse imports
that broke the circular-dependency check and EE build task scheduling. Test
assertions and production export behavior are unchanged.

Focused CI verification passed: `scripts/check-circular-deps.mjs` against a
fresh Nx project graph reports only the three existing baselined cycles, and
`nx build-deps server --output-style=static` succeeds with the EE workflow
environment. Nx cache and workspace data were directed into this worktree.
No test suites or full Next.js build were run in this CI-fix round.
