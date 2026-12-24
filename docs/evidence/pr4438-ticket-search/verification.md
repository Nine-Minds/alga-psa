# PR #4438 ticket search verification

## Review first

Captain decision: with both `ALGA-2026-0002826` and `TICKET-ALGA-2026-0002826` loaded, unmarked `Ticket ALGA-2026-0002826` currently selects only the literal `TICKET-ALGA-2026-0002826` row. The repair preserves this behavior for captain sign-off.

## Current repair

The helper stays pure, uses the existing shared identifier canonicalizer for both query and loaded ticket numbers, and preserves loaded-row portal filtering. It captures a hash before stripping a recognized label; the named-label boundary is `/^ticket(?:\s*:|\s+number\b\.?\s*|\s+no\b\.?\s*)/i`, so `Ticket No. #ABC123` is hash-marked while `TICKET NORTH-...` remains a literal identifier.

The matching rule is centralized in `resolveTicketNumberMatches`:

- Existing complete-reference classifications require canonical equality.
- Hash-marked references require equality, including short letter-prefixed and numeric IDs, except incomplete ALGA references matching `/^alga\d{1,10}$/i`.
- Incomplete ALGA references, unmarked numeric fragments, and bare `Ticket <digits>` fragments under 11 canonical digits use substring matching, even with an exact numeric row present.

Title, status, and priority retain case-insensitive substring matching against the original trimmed query. MSP card 60496638 can reuse the helper without changing its current cleaner behavior.

## Focused verification on repaired source

The following commands were run against repair commit `edc64165a5cc0702d2f4a566ab8bd62a596c18d6`, pushed to the existing PR branch. The documentation-only follow-up does not change the tested code.

| Command | Result |
| --- | --- |
| `cd shared && npx vitest run ticketClients/__tests__/ticketReferenceSearch.test.ts` | 1 file, 114 tests passed |
| `cd packages/client-portal && npx vitest run --config vitest.config.ts src/components/tickets/ticketSearchPredicate.test.ts` | 1 file, 188 tests passed |
| `cd packages/client-portal && npx vitest run src/components/tickets/TicketList.statusSources.contract.test.ts src/components/tickets/ClientAddTicket.visibility.test.tsx src/actions/client-portal-actions/client-tickets.visibility.test.ts` | 3 files, 33 tests passed |
| `cd server && npx vitest run src/test/unit/searchIdentifier.test.ts` | 1 file, 6 tests passed |
| `npx nx run-many -t typecheck -p @alga-psa/shared @alga-psa/client-portal` | Both workspace typechecks passed |
| `npx nx build @alga-psa/client-portal` | Passed; 50 dependencies plus portal target, all 51 tasks satisfied from local Nx cache |

The shared and portal search suites cover the requested identities. Literal `TICKET NORTH-2026-0002826` is returned for all three spellings only when that row is loaded, and `RTH-2026-0002826` alone yields zero. Hash-marked `ABC123` selects only the exact short row alongside `ABC1234`, and `ABC1234` alone yields zero, including `Ticket No. #ABC123`. `Ticket No. #ALGA-2026-0002826` selects ALGA. `Ticket #ALGA-2026-000282` and `Ticket #ALGA-2026` find ALGA incrementally. `2826` and bare `Ticket 2826`, `Ticket 28-26`, and `Ticket 28 26` select all loaded number substrings; with numeric `2826` absent they still find ALGA. Hash-marked numeric spellings select only exact numeric row `2826` when present and zero rows when only ALGA is loaded. Portal row fixtures use distinct IDs and unrelated titles, statuses, and priorities. Existing padded email-paste and padded partial-title cases remain covered.

Focused command outputs are in [`logs/`](logs/): shared ticket reference, portal ticket search, portal status and visibility, MSP identifier cleaner, typechecks, and client-portal build. The test commands above ran directly in each package. An initial root-level Vitest invocation was invalid because the root config did not discover those explicitly named package tests; it produced no tests and is not counted as verification.

## Browser evidence and revision attribution

The existing [e578 browser walkthrough](http://100.82.172.57:8174/evidence/e578/walkthrough.webm) was recorded on `e57869bc420e54232d1b0aff620843d93abf206f`. It shows a pasted `Ticket #ALGA-2026-0003826` query returning the matching ALGA ticket, a partial title search returning a different ticket, and numeric fragment examples (`Ticket 3857` and `Ticket 38-57`) returning a loaded ALGA ticket. It does not demonstrate the repaired `TICKET NORTH` boundary, short hash-marked letter IDs, the `Ticket No.` hash case, or the exact-versus-substring `2826` matrix. The current identity matrix is established by the automated tests above, not by that recording. A browser recording of this repair revision belongs to Prepare Human Review.

## Historical results

- The prior report’s 95 shared / 125 portal counts and 6 MSP cleaner tests were attributed to `c52677a1dc0d9b234581b638ad5ea133eb2694d8`; they describe that tested revision, not this repair.
- The 124 portal / 94 shared results belong to `90cd75fc8d012c3f8ebac7c480ac796a24b2da84`.
- The 94 portal / 63 shared results belong to `9f60ecf9337985dce614342bd456cea3aa20391a`.
- The 105 portal / 75 shared results belong to `66ff825fa5672f8ff05a5483d01c567e11f2d116`.

External CI is separate from the builder execution: the PR is open at the pushed revision, and GitHub returned an empty `statusCheckRollup` when queried. No external CI result is available from that response.
