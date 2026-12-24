# PR #4438 ticket search verification

The check results in this directory apply to the revision identified by the commit that adds this evidence.

## Review first

Q1 for the captain: when the unmarked query is `Ticket ALGA-2026-0002826` and both `ALGA-2026-0002826` and `TICKET-ALGA-2026-0002826` are loaded, should the literal `TICKET-` identifier keep precedence? Existing behavior and regression tests preserve that choice pending the captain's decision.

## Changes

The shared pure helper now classifies complete references by ticket-number structure: an alphabetic prefix with a final serial of at least seven digits, or the repository's complete year/month/serial and slash-separated year/serial shapes. Classification uses the separated form so partial year/serial searches remain partial. Complete references compare the entire compact, case-insensitive query and stored number. Portal filtering stays in the browser over loaded rows; the MSP search implementation is untouched.

## Focused test results

- `npx vitest run --config shared/vitest.config.ts ticketClients/__tests__/ticketReferenceSearch.test.ts` — 63 passed.
- From `packages/client-portal`: `npx vitest run --config vitest.config.ts src/components/tickets/ticketSearchPredicate.test.ts` — 94 passed.

Exact regression matrix, each query run independently, with titles/statuses/priorities that do not match:

| Query | Only `TIC000282600` loaded | `TIC00028260` and `TIC000282600` loaded |
| --- | --- | --- |
| `TIC00028260` | no rows | exact `TIC00028260` only |
| `TIC-00028260` | no rows | exact `TIC00028260` only |
| `TIC 00028260` | no rows | exact `TIC00028260` only |
| `2826` | `TIC000282600` | both rows |
| `28-26` | `TIC000282600` | both rows |
| `28 26` | `TIC000282600` | both rows |

The suites also cover yearless and year-based prefixes, seven, eight, and nine-plus digit serials, compact/hyphenated/spaced queries, longer numeric and `-A` suffixes with the exact row present and absent, pasted ALGA email forms, padded title/status/priority searches, explicit labels, and literal `TICKET-` precedence.

## Typecheck and build

- `npx nx typecheck @alga-psa/shared` — passed.
- `npx nx typecheck @alga-psa/client-portal` — passed.
- `npx nx build @alga-psa/client-portal` — passed (51 tasks; 13 outputs read from local cache).

No app server was started. The previous browser recording under `~/.alga-xo/reviews/client-portal-ticket-search-2826/evidence/e24f/` demonstrates `e24f6d131fe5d5dfa8803b5cb4025680e21b6416`, not this verification revision. No browser recording was made for this revision.
