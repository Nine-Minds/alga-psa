# Client portal: reconfirm a quote when its total changed before accept

- **Date:** 2027-01-01
- **Card:** e60ed851-a4db-4453-a097-392cf037d770
- **Ticket:** alga-2027-0003962
- **Status:** Design, not implemented

## 1. Context and base commit

In the client portal, a customer can accept a quote at a total they never saw. The page shows $220. The tax rate is raised after the quote was last saved. The customer accepts, and the server recalculates and stores $224 without comparing the two.

The wanted behavior: refuse the accept, show the new total, say that it changed, and let the customer accept again. An emailed quote link already refuses in this case.

| Item | State |
| --- | --- |
| Branch | `codex/seattle-e60ed851-a4db-4453-a097-392cf037d770` at `86d688f047` |
| PR #5137 (card 1dbfdb74-9cf2-4d2f-83c0-1a8f3e4dae07) | Merged to `main` 2027-01-01 06:18 UTC as `1d6f0164d6` |
| PR #5137 on this branch | **Not present.** The branch was cut before the merge |
| `origin/main` when this was written | `c2dc8273fa`, 176 commits ahead of the branch. Includes PR #5137 |

**Merge `origin/main` into the branch before writing code.** PR #5137 changes all four source files named below. All `file:line` references are to `c2dc8273fa`, not to the current branch.

PR #5137 matters here in three ways:

- `decideInTransaction` now recalculates on **every** decision, not only when optional lines are submitted (`quoteDecisionService.ts:382`).
- A decision stores a snapshot, and decided quotes are shown from it. Nothing may change the amounts after the snapshot is taken.
- A `sent` quote can no longer be edited, and it cannot return to draft (`shared/lib/quotes/quoteStatusTransitions.ts`). Its total can therefore change only through tax inputs: rates, caps, holidays, the client's region or exemption, or a location's region.

## 2. Current behavior

### Portal

| Step | Where |
| --- | --- |
| Page load returns the **stored** totals, plus each line's tax at **today's** rate | `client-billing.ts:566-635` |
| No optional lines: the page shows the stored total | `QuoteDetailPage.tsx:146-147`, `:166-171` |
| Optional lines: the browser computes the total from today's line taxes and the local choices | `QuoteDetailPage.tsx:146-161` |
| Accept sends the quote ID and the chosen optional line IDs. It does not send the total | `QuoteDetailPage.tsx:173-197` |
| `acceptClientQuote` passes them to `decideQuote` in one transaction | `client-billing.ts:659-690` |
| The service locks the quote row, then authorizes and checks that it is `sent` | `quoteDecisionService.ts:353-362` |
| It saves the choices and recalculates | `quoteDecisionService.ts:373-382` |
| It marks the quote accepted and takes the snapshot. **No comparison is made** | `quoteDecisionService.ts:397-432` |

The gap has two forms:

- **Without optional lines**, the page can show an old total even right after loading, because it shows what is stored.
- **With optional lines**, the page is right when it loads. It goes out of date if the rate changes while it is open.

### Emailed link

`quoteLinkDecisionService.ts:272-283` runs under the quote lock, before `decideQuote`:

1. `reconcileQuoteTotalsWithEngine` recalculates. If the stored figures differ, it **saves the corrected figures** and the function returns `{ status: 'changed' }`. The return does not throw, so the correction is committed.
2. It compares a fingerprint of the content shown. A mismatch also returns `{ status: 'changed' }`.

`QuoteLinkDecisionPanel.tsx:178-187` then shows a warning titled "This quote has changed" and asks the customer to reload.

## 3. Design

### 3.1 Compare the amount that would be frozen

Add an optional input and one result to `quoteDecisionService.ts`:

```ts
export interface DecideQuoteInput {
  // ...
  /** Total the client was shown, in minor units. When set, an accept at any other total is refused. */
  expectedTotalAmount?: number;
}

export interface QuoteDecisionTotals {
  subtotal: number;
  discount_total: number;
  tax: number;
  total_amount: number;
}

export type QuoteDecisionResult =
  // ...
  /** The total differs from `expectedTotalAmount`. The quote is still `sent`; `totals` are for the submitted selection. */
  | { status: 'total_changed'; totals: QuoteDecisionTotals };
```

In `decideInTransaction`, directly after `recalculateQuoteFinancials` (`:382`) and before the transition:

1. If this is an accept and `expectedTotalAmount` is set, read the four amounts from the quote row.
2. If `total_amount` equals `expectedTotalAmount`, continue as today.
3. Otherwise, put the optional lines back to the selection in `authorized.quote.quote_items`, recalculate again, and return `total_changed` with the amounts read in step 1.

Reuse `persistOptionalQuoteSelections` with the originally selected IDs for step 3. `is_selected` is `NOT NULL`, so this restores it exactly.

Why this shape:

- **The comparison uses the final saved amount.** The transaction runs at `READ COMMITTED`, so a rate can change between a separate check and the recalculation. Comparing after the recalculation leaves no such gap, and needs no isolation change or retry loop.
- **The refusal returns, it does not throw.** The corrected total is committed, as with the emailed link. A customer who reloads sees $224, not $220 again.
- **The refusal keeps the MSP's optional selection.** Only an accept saves the customer's choices, as today.
- **Nothing else happens on a refusal.** There is no status change, decision row, activity, snapshot, opportunity hook or notification. All of these come later in the function.

`reconcileQuoteTotalsWithEngine` is not enough by itself. It checks the stored selection, not the one the customer chose. It also cannot see that an open page is out of date when the stored total has already been corrected, for example by an emailed-link attempt.

### 3.2 Portal action contract

```ts
export type ClientQuoteTotalChanged = {
  status: 'changed';
  /** The open quote, with line taxes at today's rates and the MSP's stored selection. */
  quote: ClientQuoteDetail;
  /** Totals for the selection the customer submitted. */
  totals: Pick<ClientQuoteDetail, 'subtotal' | 'discount_total' | 'tax' | 'total_amount'>;
};

acceptClientQuote(
  quoteId: string,
  selectedOptionalQuoteItemIds: string[],
  shownTotalAmount: number,
): Promise<ClientBillingActionResult<ClientQuoteDetail | ClientQuoteTotalChanged>>
```

- `changed` is the word the emailed link uses. It is not a quote status, so `status` tells the two results apart.
- It is a result, not an `actionError`, because the page needs the new figures.
- `shownTotalAmount` is required. If it is not a safe integer, return the existing `errors.billing.quoteStaleAccept` action error and do not call `decideQuote`. Otherwise a caller could skip the check by leaving it out.
- Move the "load the quote and add line taxes" block (`client-billing.ts:602-625`) into a helper used by both `getClientQuoteById` and the refusal. The page needs the new line taxes so that later toggles use the new rate.
- Handle `total_changed` before `quoteDecisionErrorFor`, and exclude it from that function's input type. Its `default` branch would otherwise report "Quote not found".

### 3.3 Page behavior

Add one piece of state to `QuoteDetailPage.tsx`:

```ts
const [changedTotal, setChangedTotal] = useState<{ previous: number; totals: ClientQuoteTotalChanged['totals'] } | null>(null);
```

- **Send** `displayTotals.totalAmount` with the accept.
- **On `changed`:** close the dialog, store the previous and new totals, and replace the quote. Before `setQuote`, set each optional line's `is_selected` to what the customer submitted. The effect at `:103-111` resets the local choices from the quote, and would otherwise discard them.
- **Show** `changedTotal.totals` in `displayTotals` while it is set, ahead of `preview` and the stored amounts.
- **Clear** it when the customer toggles a line, when an accept succeeds, and when a different quote loads.
- **Place the notice** directly above the accept controls in `footerSlot`, as `<Alert id="quote-total-changed" variant="warning">`. The customer has just used that button, so the top of a long quote may be off screen.

Copy, in `features/billing`:

| Key | English |
| --- | --- |
| `quotes.detail.totalChanged.title` | The total has changed |
| `quotes.detail.totalChanged.body` | The total changed from {{previous}} to {{total}}. This quote has not been accepted. To accept it at the new total, select Accept quote again. |

Format both amounts with `useCurrencyFormat().money` and the quote's currency, as `QuoteDocumentView` does.

To accept again, the customer uses the same **Accept quote** button and confirmation dialog. No reload is needed. An unchanged total takes the same steps as today.

**The server's total must override the browser preview.** The preview can disagree with the tax engine permanently, not just for a moment. When a discount applies and the tax rate has a cap, brackets or several components, `discountedRowTax` (`packages/core/src/lib/quoteTotals.ts:191-198`) keeps the tax on the full price, while the server taxes the discounted price.

Example: a $200 line, a $100 discount, and a 10% rate capped at $15. The preview shows $115 and the server stores $110. If the page kept showing its own preview, every accept would send $115 and be refused. With the override, the customer is refused once, sees $110, and can accept.

The same override covers the case where no preview is available and the page shows stored totals for a different selection.

### 3.4 Cases

| Case | Result |
| --- | --- |
| Total unchanged | Accepted, as today |
| Tax rate raised or lowered | Refused once with the new total. Any difference counts, in either direction |
| Optional lines chosen | The total compared is the one for those choices |
| Total changes again before the second accept | Refused again with the newer total |
| Already accepted, rejected, expired or cancelled | The status check runs first. The existing "not in a valid state" error is returned and nothing is written |
| Two accepts at once | The row lock orders them. The second sees a decided quote, as today |
| Accept succeeded but the response was lost | The retry gets the existing "not in a valid state" error |
| Rate changes after the accept commits | No effect. Amounts and snapshot are already fixed |
| Tax changes but the total does not | Accepted. The customer agreed to that total |
| Portal reject | Not checked. The emailed link does check its fingerprint on reject, but a reject commits the customer to no amount |

**Rounding.** All quote amounts, line prices and quantities are `bigint` minor units, and tax is rounded up to a whole minor unit. Compare integers exactly, with no tolerance and no formatted strings.

### 3.5 Other callers

| Caller | Change |
| --- | --- |
| `quoteLinkDecisionService.ts:300` (emailed link) | Does not send `expectedTotalAmount`. Its `switch` on the result is exhaustive, so add `case 'total_changed': return { status: 'changed' };` |
| `quoteActions.ts:2270` (MSP **Mark as accepted**) | None. It throws on any result other than `decided` |
| `orderedQuoteImportService.ts:366` (imported orders) | None, for the same reason |
| `rejectClientQuote` | None, apart from the narrowed `quoteDecisionErrorFor` type |

`QuoteDetailPage.tsx` is the only product caller of `acceptClientQuote`. No REST endpoint, generated API document, database column or migration is involved.

## 4. Implementation checklist

1. Merge `origin/main` (must contain `1d6f0164d6`).
2. `packages/billing/src/services/quoteDecisionService.ts`: input, result, comparison and restore.
3. `packages/billing/src/services/quoteLinkDecisionService.ts`: the new `case`.
4. `packages/billing/src/services/index.ts`: export `QuoteDecisionTotals` if the portal needs the type.
5. `packages/client-portal/src/actions/client-portal-actions/client-billing.ts`: required argument, validation, `changed` result, shared load helper.
6. `packages/client-portal/src/components/billing/QuoteDetailPage.tsx`: send the total, handle `changed`, override, notice.
7. `server/public/locales/{en,af,de,es,fr,it,nl,pl,pt,sv}/features/billing.json`: two strings. Generate `xx` and `yy` with `npm run generate:pseudo-locales`.
8. `docs/billing/quoting-system.md`, "Accept / Reject (portal)": describe the refusal. In "Quote Detail", correct the line that says optional choices survive a page reload. They are saved only on accept.
9. Update existing tests that call `acceptClientQuote` without a total:
   - `client-billing.quote.test.ts`
   - `quoteLifecycle.integration.test.ts:419`, `:449`
   - `quoteLineImages.integration.test.ts:565`

## 5. Test plan

### Database tests

Add to `server/src/test/integration/quoteLifecycle.integration.test.ts`. It already calls the real portal action against a real database. Seed a tax region, a 10% rate and a taxable $200 line.

1. **Main case.** Load the quote and confirm $220. Raise the rate to 12%. Accept with `22000`.
   - The result is `changed` with `total_amount: 22400`.
   - The quote is `sent` with a stored total of `22400`.
   - There is no decision row, `accepted` activity or `QUOTE_ACCEPTED` event.
   - Accept with `22400`. It succeeds, with one decision row and an accepted total of `22400`.
2. **Unchanged total.** One call with the shown total is accepted.
3. **Optional lines, unchanged rate.** For both the selected and unselected choice of a $50 line, the total for that choice is accepted.
4. **Optional lines, changed rate.** Submit a selection that differs from the stored one. The refusal returns the total for the submitted selection, and the stored `is_selected` values do not change. The second accept saves the submitted selection.
5. **Total already corrected elsewhere.** Save the new total with `reconcileQuoteTotalsWithEngine`, then accept with the old one. It is refused.
6. **Already accepted.** Accept, raise the rate, then accept again with the old and the new total. Both return the existing error. Quote amounts, decision rows and snapshot do not change.
7. **Capped rate with a discount.** Use the example in 3.3 with an optional line present. Accepting at the preview total is refused. Accepting at the returned total succeeds.

### Action tests

In `client-billing.quote.test.ts`:

8. A missing, `NaN` or fractional total returns the action error and writes nothing.
9. The `changed` result contains only the allowed quote fields: no cost, internal notes or staff IDs.

### Page tests

New file `packages/client-portal/src/components/billing/QuoteDetailPage.totalChanged.test.tsx`, in jsdom, with the actions mocked:

10. Accept sends the displayed total, including after an optional line is toggled.
11. On `changed`, the notice shows both totals, the page shows the new total, the customer's choices remain and the accept button is enabled. The second accept sends the new total.
12. When the preview disagrees with the returned totals, the returned total is shown and sent.
13. Toggling a line clears the notice and returns to the live preview.

### Regression checks

Run `quoteDecisionService.integration.test.ts` and `quoteLinkDecision.integration.test.ts` unchanged, the billing and client-portal type checks, and `npm run test:i18n`.

In the running app, open a taxed quote in the portal, raise the rate in another session, then accept twice.

## 6. Open questions

None of these block implementation. The design uses the default shown.

1. **Should a lower total also ask again?** Default: yes. The emailed link does, and the accepted amount should be the one shown.
2. **Should the portal refuse when the tax changed but the total did not?** Default: no. The request is about the total. The emailed link is stricter because it records a signature over the full content.

## 7. Out of scope

- The quote editor's total: card cd34733d-9dc9-4de7-a7c6-1ce3748f05cf.
- **Making the browser preview match the tax engine** for capped, bracketed or composite rates with a discount. This design stops a wrong total from being accepted, but those customers are asked to confirm once more. It deserves its own card.
- **The emailed link's preview with optional lines and a discount.** `publicQuotePreview.ts:15-25` does not pass the tax rate to the shared calculation, so it shows tax on the full price even for simple rates. The link's fingerprint does not compare the displayed total, so the accepted total can differ from the one shown. For a $200 line, a $100 discount and a 10% rate, the shared calculation gives $120 with the link's inputs and $110 with the portal's. This was not reproduced in the running app. It also deserves its own card.
