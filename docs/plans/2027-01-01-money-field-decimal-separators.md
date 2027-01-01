# Money fields: read a dot or a comma as the decimal sign in every language

Ticket: alga-2027-0003966. Checked against `65e55bbb5a`.

## Problem

`CurrencyInput` keeps digits, the minus sign and the locale's own decimal sign, and drops
everything else. `22.50` typed in French or German, or `22,50` in English, becomes 2250.

## Root cause

- `packages/ui/src/components/CurrencyInput.tsx:44-55`: `parseCurrencyValue` drops the other separator.
- `CurrencyInput.tsx:76-85` passes that parser to `useNumberText`. `edit` (`packages/ui/src/lib/useNumberText.ts:55-62`)
  emits the wrong number on each key. `commit` (`:71-86`, on blur and Enter) then formats it as if it were right.
- `packages/ui/src/components/NumericInput.tsx:18-34` already has a better rule, but only number fields use it.

The parser alone cannot be swapped. `CurrencyInput` shows grouped text (`CurrencyInput.tsx:30-36`), so
deleting the last digit of an English `1,234` leaves `1,23`. That reads 123 today and would read 1.23
under the new rule. In French the group sign is a space, so only comma and dot groups have this problem.

## Measured today

| Typed | Locale | CurrencyInput | NumericInput |
|---|---|---|---|
| 22.50 | fr, de | 2250 | 22.5 |
| 22,50 | en | 2250 | 22.5 |
| 1.234,56 | en | 1.23456 | 1234.56 |
| 1,234.56 | fr, de | 1.23456 | 1234.56 |
| 1 234,56 (space, U+00A0, U+202F) | en | 123456 | 1234.56 |
| 0.500 / 0,500 | fr, de / en | 500 | 0.5 |
| 1,234,56 | en | 123456 | 1.23456 |
| −5,00 (U+2212, as Swedish shows it) | sv | 5 | -5 |

The last three rows are not on the card. The Swedish row means that editing a negative amount can lose its sign.

## The rule

One function for both fields. It keeps digits, dots, commas and a leading minus (`-` or U+2212), then:

1. Both separators present: the last one is the decimal sign, unless it occurs more than once; then it groups.
2. One kind of separator, grouping whole thousands (`1,234,567`), or a single one before exactly three
   digits that is not the locale's decimal sign (`1,234` in en, `1.234` in fr and de): it groups.
3. Otherwise its **last** occurrence is the decimal sign: `22.50`, `22,50`, `12.`, `0,500`, `1,234,56` (1234.56).

Rule 3 changes `NumericInput` in one place: today it takes the first occurrence, so `1,234,56` is 1.23456.
With `lastIndexOf` in place of `indexOf`, all existing tests of both fields pass.

## Changes

1. **New `packages/ui/src/lib/numberText.ts`.** Move `normalizeNumberText`, `GROUPED` and
   `getNumberSeparators` here, with the `lastIndexOf` change. This also avoids an import cycle between
   the two components, as `NumericInput` imports `getNumberSeparators` from `CurrencyInput` today.
   Nothing else in the repo imports it.
2. **`NumericInput.tsx`.** Import from there. Nothing else changes.
3. **`CurrencyInput.tsx`.**
   - `parseCurrencyValue` becomes `Number.parseFloat(normalizeNumberText(raw, locale))`. It does not round.
   - Pass `useNumberText` a second formatter for the focused field: same decimals, `useGrouping: false`, `-` for U+2212.
   - From `min={0}` up, strip U+2212 as well as `-`.
   - Add `onFocus`, and still call the caller's `onFocus`. Skip a `readOnly` field.
4. **`useNumberText.ts`.** Add an optional `formatFocused` and a `focus()` handler.
   - On focus, if nothing has been typed, replace grouped text with ungrouped text. Emit nothing.
   - Set `input.value` and the mapped selection in the handler, then set the state to the same text.
     Changing the state alone loses the select-all that Tab gives.
   - While focused, text written by the hook (Enter, an outside change) is ungrouped. On blur it is grouped again.
   - `NumericInput` does not pass `formatFocused`, so it behaves as before.
5. **`docs/ui/design_guidelines.md`, "Number fields".** `CurrencyInput` reads both signs, and groups thousands only
   while it is not focused.

No screen changes, so every screen that renders `CurrencyInput` gets the fix.
`CurrencyTextInput` stays as it is: `decimalTextToMinorUnits` (`packages/core/src/lib/formatters.ts:35`) rejects
the other separator with an error, so it cannot store a wrong amount.

## Edge cases

- **Three digits after one separator.** `12.345` is 12345 in fr and de, and 12.345 in en, as in both fields today.
  This keeps amounts with three decimals in the locale's own notation.
- **More than two decimals.** The parser returns all of them. The tax cap form needs this to refuse `5.001`.
- **Zero-decimal currencies.** JPY 1234 shows `1,234`, and `1234` when focused. A stored 12.5 still shows `12.5`.
- **Only visiting a field** emits nothing, even if the stored number has more decimals than are shown.
- **Autofocus.** The contract simulator opens its field with `autoFocus` (`ScenarioPanel.tsx`), so that path needs a test.
- **Text that is not a number**, such as `12-3`: `CurrencyInput` reads 123 instead of 12, as `NumericInput` does.

## Tests

"Now" is the result on `65e55bbb5a`.

`packages/ui/src/components/CurrencyInput.test.tsx`, each for en, fr and de:

| # | Case | Expected | Now |
|---|---|---|---|
| 1 | Parser: `22.50`, `22,50`, `22.5`, `22,5` | 22.5 | Fails for the other separator |
| 2 | Typed with `userEvent`, then blur; and then Enter: `22.50`, `22,50` | 22.5 emitted last; text is the locale's 22.50 | Fails for the other separator |
| 3 | `1,234.56`, `1.234,56`, `1 234,56` with space, U+00A0, U+202F | 1234.56 | Fails outside the locale's style |
| 4 | `1,234` and `1.234` | en 1234 and 1.234; fr, de 1.234 and 1234 | Passes; guards the rule |
| 5 | `1,234,567`, `1.234.567` | 1234567 | Fails for the other separator |
| 6 | `1,234,56`, `1.234.56` | 1234.56 | Fails |
| 7 | `0.500`, `0,500` | 0.5 | Fails for the other separator |
| 8 | Shown 1234 JPY: focus, Backspace, blur | 123, never 1.23 | Value passes; fails with a parser-only fix |
| 9 | Shown 1234.56: focus; then blur | No group sign, then grouped; no `onChange` | Fails |
| 10 | Shown 1234.56: Tab in, type 5 | 5 (selection kept) | Passes; fails if the selection is lost |
| 11 | Enter in a focused field with 1234.56, then Backspace | 1234.5 | Passes; fails if Enter groups again |
| 12 | `autoFocus` with 1234.56 | Ungrouped | Fails |
| 13 | `12.` and `12,` while typing | Text kept, 12 emitted | Passes |

Also: `sv` -5 survives the format and parse round trip (fails now); `min={0}` refuses U+2212 (fails now);
a caller's `onFocus` runs; an outside change while focused shows ungrouped.

`NumericInput.test.tsx`: add `1,234,56` is 1234.56 (fails now).

`server/src/test/unit/tickets/ticketChargeCards.test.tsx`: PR #4621 is still open, so there is no ticket price
field on main to test. If it is on main before this merges, merge main and restore the four French `22.50` cases
(add and edit, by click and by Enter; original in `ff84742874`), expecting `rate: 2250`. If it is not, those
cases still have to be added after it lands.

## Verification

1. Run the new tests against the old source and keep the failures, then against the fix.
2. Run both field test files and every suite that renders `CurrencyInput`: billing, inventory, assets and the server
   tests (`TaxCapFields`, `receiveStockSearch`). Several check grouped text in a field that is not focused.
3. Type-check and lint `packages/ui`.
4. In the browser, in en, fr and de, on a product price and a contract line rate: type `22.50` and `22,50`, save,
   reload, and check that 2250 cents are stored. Delete a digit from a grouped amount. Tab in and type over.
