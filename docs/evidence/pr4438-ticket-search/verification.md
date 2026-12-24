# PR #4438 ticket search verification

## Review first

Captain decision: should unmarked `Ticket ALGA-2026-0002826` prefer the literal `TICKET-ALGA-2026-0002826` when both that row and `ALGA-2026-0002826` are loaded? The current regression preserves literal `TICKET-` precedence pending that decision.

## Repair behavior

The helper trims the input, records a leading `#`, `Ticket #`, or bare `Ticket` label case-insensitively, and uses the shared canonicalizer for query and stored ticket numbers. Canonicalization folds case and removes whitespace, hyphens, dots, underscores, and slashes. Completeness is classified after canonicalization. Labeled queries and complete identifiers require canonical equality. An absent exact identifier returns zero number matches. Only unmarked incomplete queries use substring matching, even when an exact row exists. The portal continues filtering loaded rows client-side; title, status, and priority use case-insensitive substring matching on trimmed original text. MSP search behavior is unchanged.

## Automated results

Tested revision: `c52677a1dc0d9b234581b638ad5ea133eb2694d8` (published on the PR branch).

- `cd shared && npx vitest run ticketClients/__tests__/ticketReferenceSearch.test.ts` — 95 passed.
- `cd packages/client-portal && npx vitest run --config vitest.config.ts src/components/tickets/ticketSearchPredicate.test.ts` — 125 passed.
- `npx nx run-many -t typecheck -p @alga-psa/shared @alga-psa/client-portal` — both passed.
- `npx nx build @alga-psa/client-portal` — passed, 51 tasks; 13 outputs from cache.
- MSP cleaner: `cd server && npx vitest run src/test/unit/searchIdentifier.test.ts` — 6 passed.

The portal matrix uses unrelated title, status, and priority values. Both suites verify that unmarked ALGA-2026-000282 finds ALGA-2026-0002826, the labeled partial returns zero, and the full identifier rejects a longer distractor. For `Ticket #2826`, `Ticket #28-26`, `Ticket #28 26`, `#2826`, `#28-26`, `#28 26`, `Ticket 2826`, `Ticket 28-26`, and `Ticket 28 26`, an ALGA-only loaded state returns zero; with exact `2826` and ALGA rows loaded, only `2826` returns. Unmarked `2826` returns the ALGA row alone or both rows, depending on loaded state.

## Historical logs

- The previous repair recorded 124 portal and 94 shared tests at `90cd75fc8d012c3f8ebac7c480ac796a24b2da84`.
- The historical 94 portal / 63 shared results belong to `9f60ecf9337985dce614342bd456cea3aa20391a`.
- The historical 105 portal / 75 shared results belong to `66ff825fa5672f8ff05a5483d01c567e11f2d116`.
- The repair counts above are measured independently and must not be attributed to either historical revision.

## Browser walkthrough

No browser recording was made for this repair revision. Automated results above are not browser evidence. Prepare Human Review should capture all three `Ticket #` numeric spellings (`Ticket #2826`, `Ticket #28-26`, `Ticket #28 26`) with the exact `2826` row absent and present, then demonstrate unmarked `2826` returning both rows. Keep that recording separate from automated test evidence.
