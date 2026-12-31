# Quote approvals: line amounts show 100 times too large

Ticket: alga-2026-0003920. Read at `54e31f1ad3`. PR #5137 read at `2b3f1b212d`. This plan comes from reading the code; nothing has been run yet.

Paths below are under `packages/billing/src/components/billing-dashboard/quotes/` unless given in full.

## 1. Root cause

Confirmed: cents are shown as dollars.

- `/msp/quote-approvals?quoteId=…` renders `QuoteDetail` (`QuoteApprovalDashboard.tsx:213-220`).
- `quote_items.unit_price` and `total_price` are integers in minor units (`server/migrations/20260320100000_create_quotes_tables.cjs:97-98`). `normalizeQuoteItem` only turns them into numbers (`packages/billing/src/models/quoteItem.ts:30-31`).
- `formatCurrency` from `useFormatters()` expects major units. It passes the value straight to `Intl.NumberFormat` (`packages/ui/src/lib/i18n/client.tsx:628-634`).
- `renderQuoteDetailRow` gives it the raw minor units (`QuoteDetail.tsx:150` and `:153`), so 50000 cents shows as $50,000.00.

The same mistake occurs in five more places in `QuoteDetail.tsx`:

| Line | Amount |
| --- | --- |
| 1286 | Location subtotal |
| 1501, 1528, 1568 | Sales order, contract and invoice lines in the conversion dialog |
| 1545 | Fixed discount in the conversion dialog |
| 1553 | Monthly total in the conversion dialog |

Two related faults stop the lines from adding up even with the right unit:

- **Discount sign.** A discount row's `total_price` is stored positive (`packages/billing/src/services/quoteCalculationService.ts`, `recalculateQuoteFinancials`), and line 153 shows it without a minus. The quote editor shows a minus (`QuoteLineItemsEditor.tsx:768`).
- **Percentage discounts.** The rate is in `discount_percentage`, not `unit_price`. The editor shows `10%` in the unit price cell (`QuoteLineItemsEditor.tsx:702-703`); `QuoteDetail` shows a money amount.

### Why the other figures are correct

- **Quote total on this page:** `formatSummaryAmount` divides by 100 first (`QuoteDetail.tsx:1034-1037`). Commit `f928dca994` added it for the summary and left the rows alone.
- **Amount in the approvals list:** divided by 100 (`QuoteApprovalDashboard.tsx:188`).
- **Saved prices:** the fault is only in rendering. This page never writes line amounts.
- **Customer document:** the PDF renderer uses `formatCurrencyFromMinorUnits` (`packages/billing/src/lib/invoice-template-ast/react-renderer.tsx:378`). The portal and public page use `money()`, which takes minor units (`packages/client-portal/src/components/billing/QuoteDocumentView.tsx:206-213`).

## 2. Callers

**`renderQuoteDetailRow`** is private to `QuoteDetail.tsx`, with two call sites: lines 1301 (grouped by location) and 1322 (flat table).

**`QuoteDetail`** has one production caller: `QuoteApprovalDashboard.tsx:215`. The routes around it are:

| Entry | Renders | Affected |
| --- | --- | --- |
| `/msp/quote-approvals?quoteId=…` | `QuoteDetail` | Yes |
| Approvals tab inside Billing (`QuotesTab.tsx:740`, `embedded`) | Opens `/msp/billing?tab=quotes&…&mode=detail`, which renders `QuoteForm` (`QuotesTab.tsx:604`) | No, already correct |
| `mode=detail` links from `SalesOrderDetail.tsx:579` and `quoteDecisionNotificationService.ts:212` | `QuoteForm` | No, already correct |

**`useFormatters().formatCurrency`** must not change. A search finds 60 files that use both names, including its definition. Those with cents convert first; others, such as `LicensePurchaseForm`, already hold major units. Dividing inside the formatter would make them all wrong.

Other quote screens that use it, all left alone:

| File | Conversion today |
| --- | --- |
| `QuoteLineItemsEditor.tsx:364-366` | `fromMinorUnits` |
| `QuoteForm.tsx:1416-1417` | `/ 100` wrapper, used by its own conversion dialog |
| `QuotesTab.tsx:151`, `QuoteTemplatesList.tsx:102`, `QuoteApprovalDashboard.tsx:188` | `/ 100` |

So the fix belongs inside `QuoteDetail.tsx`, and no other screen can become 100 times too small through it.

## 3. The fix

One production file: `QuoteDetail.tsx`.

1. Import `fromMinorUnits` from `@alga-psa/core`, as the editor does. Inside the component, beside `useFormatters()`, add one helper:

   ```ts
   // Quote amounts are stored in minor units; formatCurrency takes major units.
   const formatMinorAmount = (minorUnits: number | null | undefined, currencyCode: string): string =>
     formatCurrency(fromMinorUnits(Number(minorUnits) || 0, undefined, currencyCode), currencyCode);
   ```

2. Pass `formatMinorAmount` to both `renderQuoteDetailRow` calls, and use it at lines 1286, 1501, 1528, 1545, 1553 and 1568.
3. Make `formatSummaryAmount` call it too, so the lines and the total use one conversion.
4. In `renderQuoteDetailRow`, for discount rows only:
   - put `-` before the line amount, as line 1545 already does;
   - for a percentage discount, show `{discount_percentage}%` in the unit price cell.

**Why not `/ 100`.** The app offers JPY, which has no minor digits. A ¥5,000 line is stored as 5000 and shows correctly on this page today; `/ 100` would turn it into ¥50. `fromMinorUnits` uses the currency's own digits. For two-digit currencies the result is identical. Step 3 also corrects this page's JPY summary, which is 100 times too small today.

No change to actions, models, calculation, migrations, translations or the shared formatter.

### Overlap with PR #5137

The PR is open and currently conflicts with main. It edits the same lines of `QuoteDetail.tsx`: it adds `formatAmount`, which shows "Hidden" for a missing amount and otherwise calls `formatCurrency(amount)` **without converting**. Whichever lands second will conflict there.

- **Resolution:** keep the PR's "Hidden" check and convert inside its helper:

  ```ts
  amount == null ? hiddenAmountLabel : formatCurrency(fromMinorUnits(amount, undefined, currencyCode), currencyCode)
  ```

  `formatSummaryAmount` must then pass minor units through, not divide first. Dividing in both places would make the summary 100 times too small.
- **Discount rows:** a hidden discount must show "Hidden", not "-Hidden". The PR already does this in the conversion dialog.
- **Test in the PR that records the defect:** "hides a location subtotal that counts a hidden line, and only that one" expects 500 minor units to show as `$500.00`. It must become `$5.00`.
- Taking the PR's side of the conflict brings the defect back. The new tests below should fail if that happens.

`QuoteApprovalDashboard.tsx` is not in the PR.

## 4. Tests

### Through Quote approvals

New file `packages/billing/tests/billing-dashboard/QuoteApprovalDashboard.lineAmounts.test.tsx`. It renders `QuoteApprovalDashboard` with `?quoteId=…` and the **real** `QuoteDetail`, mocking only actions and navigation. `formatCurrency` in the mock formats major units with `Intl.NumberFormat`, matching the real contract.

Fixture, USD, status `pending_approval`:

| Line | Qty | `unit_price` | `total_price` | Unit price shown | Line amount shown |
| --- | --- | --- | --- | --- | --- |
| Managed support | 3 | 12345 | 37035 | $123.45 | $370.35 |
| Setup | 1 | 17965 | 17965 | $179.65 | $179.65 |
| Fixed discount | 1 | 5000 | 5000 | $50.00 | -$50.00 |

Subtotal 55000, discount 5000, tax 0, total 50000.

Assertions:

1. Each row shows exactly the unit price and line amount above, read from that row's cells.
2. The displayed line amounts, parsed back to cents, sum to the displayed total: 370.35 + 179.65 − 50.00 = $500.00.
3. `$12,345.00`, `$37,035.00` and `$50,000.00` do not appear.

### In `packages/billing/tests/quote/quoteDetail.test.tsx`

4. A 10% discount row shows `10%` and a negative line amount.
5. With items at two locations, each location subtotal is in dollars and matches its rows.
6. The conversion dialog shows contract, invoice and sales order lines, a fixed discount and the monthly total in dollars.
7. A JPY quote with a 5000 line shows 5,000 yen in the row and the total, not 50 or 500,000.

Existing test T010 (summary amounts) must pass unchanged.

### Checks

- Tests 1–6 fail before the fix; test 7's total fails and its row passes. All pass after it.
- Run the billing quote and billing-dashboard suites, including the static i18n checks that read `QuoteDetail.tsx`, and typecheck the billing package.
- In the browser, on the guest: open the same quote from Quote approvals, from Billing, and as a PDF. The amounts must match. The guest's seeded quotes have no quantity above 1 and no discount, so create one like the fixture first.
- Compare the stored quote and item rows before and after viewing. They must be unchanged.

## 5. Risks and scope

**Risks**

- The #5137 merge, above, is the main one.
- Lines plus tax equal the total only when tax is zero. With tax, lines sum to subtotal minus discount. Optional lines the client has not chosen appear in the table but not in the total, as they do today.
- A location subtotal leaves discounts out, as it does today. It therefore will not equal the sum of a group that contains a discount.
- A fixed discount larger than its base is capped, so its unit price can exceed its line amount. That is the saved calculation.

**Out of scope**

- Saved values, calculation, conversion logic and the customer document.
- The hard-coded `/ 100` in `QuoteForm`, `QuotesTab`, `QuoteTemplatesList`, the approvals list and quote emails. It is right for two-digit currencies and 100 times too small for JPY. It needs its own card. Until then a JPY quote's amount in the approvals list will not match its detail page.
- The minus sign on discount rows in the client portal document (`QuoteDocumentView.tsx:317`), which shows them as positive.
- Merging the duplicated conversion dialogs in `QuoteDetail` and `QuoteForm`.
