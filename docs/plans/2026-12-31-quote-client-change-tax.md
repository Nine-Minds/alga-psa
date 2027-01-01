# Quotes: match tax to the new client when the client changes

Ticket: alga-2026-0003921. Status: design, no application code written yet.
Line numbers refer to `main` at `54e31f1ad3`. PR #5137 was read at `2b3f1b212d` and PR #4421 at `141da32c8b`.
The cause below comes from reading the code; the failing tests in section 6 come first in the implementation.

## 1. Summary

- **Cause:** each recalculation saves the tax area it worked out into `quote_items.tax_region`. The next recalculation treats any saved area as hand-picked, so the first client's area sticks.
- **Rule:** when the client changes on a draft quote, a line whose tax area belongs to the old client gets a new one from the new client. Any other tax area is kept. The user or API caller is told about both.
- **Size:** one new shared file, plus small hooks in the quote model, the tax preview, the editor and the REST service. No migration and no change to the tax engine.

## 2. Root cause

All three paths meet in the same two places:

1. `shared/billingClients/quoteRowTax.ts:151` picks the area as `item.tax_region ?? location region ?? client region`. The comment at line 146 calls a non-null `tax_region` a manual override.
2. `packages/billing/src/services/quoteCalculationService.ts:120` saves the resolved area back to `quote_items.tax_region`, so an automatic area looks like a manual one from then on.

After a client change, `Quote.update` (`packages/billing/src/models/quote.ts:299`) does recalculate (line 325). `calculateTaxForAmount` gets the new `clientId`, but also the old `regionCode`. In `shared/billingClients/taxEngine.ts:643-691`, a supplied region decides the rate. The $100 line therefore stays at 10%.

Tax exemption and reverse charge are checked before the region (`taxEngine.ts:630-641`), so an exempt new client already gets zero tax. Its lines still keep the old area.

| Path | What happens today |
| --- | --- |
| Editor | On a client change, `QuoteForm.tsx:1806-1838` clears each line's `location_id` and the effect at lines 482-512 sets the new client's default location. Neither touches `tax_region`. The preview sends the old area (`quoteLineItemDraft.ts:245`), so it is wrong before saving. Save calls `updateQuote` (line 894), then `updateQuoteItem` for each line (line 942) with the old area again (line 221). |
| Server action | `updateQuote` (`quoteActions.ts:937`) calls `Quote.update` at line 998. Neither `tax_region` nor `location_id` is reconsidered. |
| REST | `PUT /quotes/{id}` reaches `QuoteService.update` (`QuoteService.ts:359`), which calls `Quote.update` at line 381. Lines also keep the **old client's locations**, so clearing `tax_region` alone would bring the old area back through the location. |

A server-only fix is not enough: the editor would write the old area back on the next call.

The workflow worker has its own `Quote.update` (`crmWorkerDal.ts`), but its two callers (`crm.ts:1997` and `crm.ts:2985`) are status transitions. It needs no change.

## 3. Hand-picked tax areas

`tax_region` has no record of who set it. The editor has no control for choosing one, so a hand-picked area can only come from the REST API, a server action call or copied lines. A third source is the product: a line created without `is_taxable` takes the area of the product's tax rate (`quoteItem.ts:273-283`).

### Options

| Option | Result |
| --- | --- |
| Keep every saved area | Never loses a choice, but does not fix the bug: every saved line has an area. |
| Clear every saved area | Fixes the bug, but drops hand-picked areas. Rejected. |
| Add a "set by" column | Exact for new lines only. Existing lines stay unknown, and it needs a migration plus changes to the API, copy flows and workspace export. Too large here. |
| **Compare with the old client, and report** | Fixes automatic areas, keeps areas that are clearly someone's choice, and reports both. **Recommended.** |

### Recommended rule

The **old client's areas** are its `clients.region_code` plus the `region_code` of every one of its locations, active or not. When `client_id` changes on a draft, for each non-discount line:

| Saved `tax_region` | Action | Reported |
| --- | --- | --- |
| Empty | Work it out for the new client, as today | No |
| One of the old client's areas | Clear it and work it out for the new client | Yes, as **changed**, with old and new area, if they differ |
| Anything else | **Keep it** | Yes, as **kept** |

Discount lines carry no tax. Their saved area is cleared by the same test and never reported.

All of the old client's locations count, not only the line's current one, because a line's location may already have been cleared: by an API caller, or by PR #5137, which clears locations before it updates the quote.

### Tradeoffs

- **A hand-picked area equal to one of the old client's areas is changed.** It cannot be told apart from an automatic one. It is never silent: the report names the line, the old area and the new one, and the caller can set it back.
- **An automatic area can look hand-picked** if the old client's address changed after the quote was saved. It is kept and reported, so the tax can be wrong until someone acts. The editor offers a one-click fix.
- **An area from the product's tax rate** is kept, unless it is also one of the old client's areas. In that case it follows the new client, as a line added in the editor does today.

### How it is reported

- **Editor, before saving:** a notice above the lines, driven by the preview. For example: "Tax area changed on 3 lines to match Acme." and "2 lines keep their own tax area (Texas). Check that it is right for Acme." The second has a button, "Use Acme's tax area", which clears the area on those lines in the draft.
- **REST and server actions:** the update response gains an optional `tax_area_changes: { changed: [{ quote_item_id, from, to }], kept: [{ quote_item_id, tax_region }] }`. It is present only when the client changed. To override a result, the caller updates the line's `tax_region`; `null` means automatic.
- **History:** one `quote_activities` row with the same data. No new table.

## 4. Draft-only guard

- The rule runs only when the client really changes, the saved status is `draft` and the quote is not a template. The check uses the row `Quote.update` has already locked (`quote.ts:308`).
- On `main`, the server accepts a client change on a sent or accepted quote and recalculates it. Only the editor blocks this (`QuoteForm.tsx:1419`). This change makes `Quote.update` refuse a **different** `client_id` on any non-draft, non-template quote, before writing anything. That includes `pending_approval` and `approved`.
- It uses PR #5137's exact message, `Quote content can only be edited in draft status`, so the two merge into one rule. REST returns 409.
- Sending the same `client_id` is not a change. The editor always sends it, so this must have no effect.
- No migration, backfill or bulk update. A draft that is already wrong is not repaired by a normal save. Changing `tax_region` to `null` on its lines corrects it.

## 5. Changes

| File | Change |
| --- | --- |
| `shared/lib/quotes/quoteClientChangeTax.ts` (new) | `loadClientTaxAreas(conn, tenant, clientId)`; `classifyLineTaxAreas(items, oldAreas)`, a pure function used by save and preview; `releaseOldClientTaxAreas(trx, tenant, …)`, which clears old areas and locations the new client does not own. |
| `packages/billing/src/models/quote.ts` | In `update`: the guard before the write, the release call just before `recalculateQuoteFinancials` (line 325), then read the new areas, write the activity row and attach `tax_area_changes`. |
| `packages/billing/src/services/quoteCalculationService.ts` | In `resolveQuoteDraftTax` (line 229): if the draft's client differs from the saved quote's, classify the lines first and return `tax_area_changes`. Still writes nothing. |
| `packages/billing/src/actions/quoteActions.ts` | `updateQuote` re-reads the quote (line 999), so it must carry `tax_area_changes` across. |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteForm.tsx` | Show the notice and button. On save, send `tax_region: null` for lines the server lists as changed, so the area is worked out from the line's new location. |
| `server/src/lib/api/services/QuoteService.ts` | Map the refusal to 409. The new field must also pass the controller's field-permission projection (`ApiQuoteController.ts:116`). |
| `packages/types/.../quote.interfaces.ts`, `quotesContractsV1.ts`, generated OpenAPI, `msp/quotes.json` | Optional response field and the notice text in every locale. |

**Locations.** The editor keeps choosing the new client's default location. For REST and direct action calls, a location the new client does not own is cleared, and the line uses the new client's own area. This matches a REST line created without a location. The caller can then set one.

**Left alone:** `quoteRowTax.ts`, `taxEngine.ts`, `quoteItem.ts`, `quoteLineItemDraft.ts` and the workflow worker.

## 6. Tests

Setup: client A in area NY at 10%, client B in area CA at 5%, and a spare area TX at 8%.

| # | Case | Expected |
| --- | --- | --- |
| 1 | One $100 line, A to B | Area CA, tax $5.00, total $105.00, one line reported as changed |
| 2 | Same, but B is tax exempt | Tax $0.00, total $100.00, not marked unresolved |
| 3 | $100 line hand-set to TX, A to B | TX kept, tax $8.00, reported as kept |
| 4 | $100 line hand-set to NY, A to B | Changes to CA, reported with NY as the old area |
| 5 | $100 and $200 lines, 10% quote discount | Subtotal $300.00, discount $30.00, tax $13.50, total $283.50 |
| 6 | Same client sent again, and no client sent | Areas, tax and totals unchanged, no report |
| 7 | B has no rate for its area | Line marked unresolved, tax $0.00 |
| 8 | B's default location is in a different area from B itself | Editor save uses the location's area and matches the preview |
| 9 | Client change on each non-draft status | Refused, and quote and lines unchanged |
| 10 | Old location cleared before the client change | Same result as case 1 |

| Level | File | Cases |
| --- | --- | --- |
| Model and action, database | New `quoteClientChangeTax.test.ts` in `server/src/test/infrastructure/billing/quotes/` | 1-10. Case 8 runs the editor's sequence: `updateQuote`, then the line updates. |
| Preview, database | Same file, through `resolveQuoteDraftTax` | 1-6 and 8. Preview equals the saved result, and nothing is written. |
| REST, database | Same file, through `QuoteService` | 1-6, 9 and 10 |
| REST, unit | `quoteUpdateLifecycle.test.ts`, `apiQuoteRedactionResponses.test.ts` | 409 mapping; the new field respects hidden fields |
| Editor | `QuoteForm.locations.test.tsx` | Notice for changed and kept lines, the button, the `tax_region` sent for each, and no notice when the client is unchanged |

Also run the existing `quoteItemTaxDerivation`, `quoteTaxEngine` and `quoteActions` suites.

## 7. Overlap

### PR #5137 (open, conflicts with `main`)

Shared files: `quote.ts`, `quoteCalculationService.ts`, `quoteActions.ts`, `QuoteForm.tsx`, `QuoteService.ts`, `quotesContractsV1.ts` and the `msp/quotes.json` locales. It does not fix this bug: `resolveQuoteItemTaxRegion` still prefers the saved area once a line's location is valid or empty.

**Recommendation:** build on `main`, not on top of #5137, because it is large and still needs a conflict merge. Whichever merges second makes these edits:

- Drop our draft guard and 409 mapping. #5137's `prepareQuoteHeaderPatch` covers them.
- Call the release step in its `Quote.update`, just before the recalculation.
- Its editor saves through `saveQuoteWithItems`. There, set `tax_region: null` for the lines `Quote.update` reports as changed, replacing our edit in `QuoteForm.tsx`.
- **REST behaves differently.** #5137 refuses a client change while any line still has the old client's location. Callers must clear or replace the locations first, and case 10 covers that. Our clearing of locations then has nothing left to do and can go.

### PR #4421 (open, no conflicts with `main`)

Shared files: `quoteActions.ts`, `QuoteForm.tsx`, `quote.interfaces.ts`, `quotesContractsV1.ts`, generated OpenAPI and the locales. Its edits are in other parts of the TypeScript files (product descriptions and copy flows). We avoid `quoteItem.ts`, `quoteLineItemDraft.ts` and `crmWorkerDal.ts`, where it changes most. Expect small text conflicts; regenerate the OpenAPI files instead of merging them by hand.

### Slice pl-0c68529e-S17 (later)

The provider design plugs quote estimates in at `quoteRowTax.ts`, which we do not touch. This change only corrects each line's area and location before that step, so S17 receives the new client's data. Classification stays in its own file with no rate logic. S17 still has to decide whether a kept area means anything to a provider that works from addresses.

## 8. Risks

- **Preview and save disagree.** Both use the same classification function, and the tests compare them.
- **The editor's save is several calls on `main`.** If it fails after `updateQuote`, the quote has the new client's area but no line locations. Saving again adds the locations but keeps that area. #5137 makes the save a single transaction.
- **Stricter API.** A client change on a non-draft quote now fails instead of recalculating. This is intended and belongs in the release note.
- **Lost location on REST.** Clearing the old client's location removes data from the line. The old value is recorded in the activity row.

## 9. Out of scope

- A "set by" column, and a tax area picker in the editor.
- Changing a line's location without changing the client. The same sticky area applies there; it needs its own ticket.
- Blocking other edits to non-draft quotes, and recalculation on status changes. #5137 covers these.
- `quotes.tax_source`. It does not follow the client today, for new quotes or changed ones. Provider work belongs to S17.
- Prices and currency on a client change.
- Repairing quotes that are already saved.

## 10. Decision for review

Case 4 is the one place a hand-picked area can change: it matches one of the old client's areas, and the change is reported. The alternative is to block the save until the user confirms. That would interrupt almost every client change, because nearly every line matches. **Recommendation: report, do not block.**
