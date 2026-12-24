# PR #4438 ticket search verification

## Review first

Captain decision: should unmarked `Ticket ALGA-2026-0002826` prefer the literal `TICKET-ALGA-2026-0002826` when both that row and `ALGA-2026-0002826` are loaded? The current regression preserves literal `TICKET-` precedence pending that decision.

## Repair behavior

The helper trims the input, records a leading `#`, `Ticket #`, or bare `Ticket` label case-insensitively, and uses the shared canonicalizer for query and stored ticket numbers. Canonicalization folds case and removes whitespace, hyphens, dots, underscores, and slashes. Completeness is classified after canonicalization. Labeled queries and complete identifiers require canonical equality. An absent exact identifier returns zero number matches. Only unmarked incomplete queries use substring matching, even when an exact row exists. The portal continues filtering loaded rows client-side; title, status, and priority use case-insensitive substring matching on trimmed original text. MSP search behavior is unchanged.

## Automated results

Tested revision: `90cd75fc8d012c3f8ebac7c480ac796a24b2da84` (published on the PR branch).

- `npx vitest run --config shared/vitest.config.ts ticketClients/__tests__/ticketReferenceSearch.test.ts` — 94 passed.
- `cd packages/client-portal && npx vitest run --config vitest.config.ts src/components/tickets/ticketSearchPredicate.test.ts` — 124 passed.
- `npx nx typecheck @alga-psa/shared` — passed.
- `npx nx typecheck @alga-psa/client-portal` — passed.
- `npx nx build @alga-psa/client-portal` — passed, 51 tasks; 13 outputs from cache.
- MSP cleaner regression — not located or run in this Draft Implementation.

The identity matrix in both suites uses unrelated title/status/priority fixture values. For `Ticket #2826`, `Ticket #28-26`, `Ticket #28 26`, `#2826`, `#28-26`, `#28 26`, `Ticket 2826`, `Ticket 28-26`, and `Ticket 28 26`, an ALGA-only loaded state returns zero; with exact `2826` and ALGA rows loaded, only `2826` returns. Unmarked `2826` returns the ALGA row alone or both rows, depending on loaded state.

## Historical logs

- The historical 94 portal / 63 shared results belong to `9f60ecf9337985dce614342bd456cea3aa20391a`.
- The historical 105 portal / 75 shared results belong to `66ff825fa5672f8ff05a5483d01c567e11f2d116`.
- The repair counts above are measured independently and must not be attributed to either historical revision.

## Browser walkthrough

No browser recording was made for this repair revision. Automated results above are not browser evidence. Prepare Human Review should capture all three `Ticket #` numeric spellings (`Ticket #2826`, `Ticket #28-26`, `Ticket #28 26`) with the exact `2826` row absent and present, then demonstrate unmarked `2826` returning both rows. Keep that recording separate from automated test evidence.
