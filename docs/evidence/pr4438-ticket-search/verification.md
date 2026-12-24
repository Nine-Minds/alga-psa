# PR #4438 ticket search verification

## Review first

Captain decision: with both `ALGA-2026-0002826` and `TICKET-ALGA-2026-0002826` loaded, bare `Ticket ALGA-2026-0002826` selects only the literal `TICKET-ALGA-2026-0002826` row. The repair keeps this exact-literal precedence when both are loaded; if the literal row is absent, it resolves to ALGA. Explicit `Ticket #ALGA-2026-0002826` always selects ALGA. Please review this dual-row choice first.

## Repair behavior

`shared/ticketClients/ticketReferenceSearch.ts` parses at most one leading label through exclusive branches, canonicalizes separators only for ticket-number comparison, and resolves against the portal's loaded rows. A whitespace-delimited bare `Ticket` plus an alphanumeric identifier considers both the whole literal and stripped payload, preferring the exact literal if loaded. Immediate `TICKET-` identifiers keep their literal meaning. Literal `TICKET NO` and `TICKET NUMBER` references remain intact when followed by numeric identifiers.

Unmarked and bare `Ticket` numeric queries stay incremental. Hash-marked numeric queries require equality. Incomplete ALGA plus 1–10 digits remains incremental. Other mixed letter/digit identifiers require equality, including identifiers ending in a letter. Pure-letter searches remain incremental. Title, status, and priority continue case-insensitive substring matching on the once-trimmed query. The portal continues filtering loaded rows in the browser; MSP search and server queries are unchanged.

The tracked plan files are present at `ee/docs/plans/2026-11-19-client-portal-ticket-search-number/{PRD.md,features.json,tests.json}`. Their existing implementation statuses are preserved. The board copies under `.alga-dev/plan/` were not changed.

## Fresh verification

These results were run against code revision `a99ee2a763f14ab44a9288ab70239731ca65ad3d`; that commit contains the tested source and regression tests. Fresh full command output is linked here:

| Command | Result |
| --- | --- |
| `cd shared && npx vitest run ticketClients/__tests__/ticketReferenceSearch.test.ts` | 1 file, 122 tests passed ([log](logs/shared-ticket-reference.log)) |
| `cd packages/client-portal && npx vitest run --config vitest.config.ts src/components/tickets/ticketSearchPredicate.test.ts` | 1 file, 198 tests passed ([log](logs/portal-ticket-search.log)) |
| `cd packages/client-portal && npx vitest run src/components/tickets/TicketList.statusSources.contract.test.ts src/components/tickets/ClientAddTicket.visibility.test.tsx src/actions/client-portal-actions/client-tickets.visibility.test.ts` | 3 files, 33 tests passed ([log](logs/portal-status-visibility.log)) |
| `cd server && npx vitest run src/test/unit/searchIdentifier.test.ts` | 1 file, 6 tests passed ([log](logs/msp-identifier-cleaner.log)) |
| `npx nx run-many -t typecheck -p @alga-psa/shared @alga-psa/client-portal` | Both workspace typechecks passed ([log](logs/typechecks.log)) |
| `npx nx build @alga-psa/client-portal` | Passed across 51 targets; 13 targets used existing Nx cache outputs ([log](logs/client-portal-build.log)) |

The shared suite separately exercises parsing and canonicalization. Portal predicate tests assert row IDs with unrelated title, status, and priority values, including all five PRD acceptance forms, padded title text, status and priority, `2826`, `Ticket Number #ALGA-2026-0002826`, short `ABC123` versus `ABC1234`, literal TICKET NO/NUMBER identities, suffix-letter identifiers, and ALGA/TICKET-ALGA precedence and fallback.

The numeric-overlap matrix is covered through the portal predicate. For each of `2826`, `28 26`, and `28-26`, unmarked and bare `Ticket ` forms return only ALGA with the ALGA row alone and return both `alga` and `numeric` when row `2826` is added. `Ticket #` forms return zero with ALGA alone and only `numeric` with both rows.

## Browser evidence handoff

Prepare Human Review owns the new same-revision browser recording, observed row IDs in both numeric fixture states, fixture reset, and walkthrough link. That capture is **pending**. For the numeric walkthrough, start with only `ALGA-2026-0002826`, then add whole-number row `2826`. In each state enter `2826`, `28 26`, and `28-26` under each of the unmarked, `Ticket `, and `Ticket #` forms. Record visible row IDs: unmarked and bare forms should show ALGA alone in the first state and ALGA plus `2826` in the second; hash-marked forms should show zero rows in the first and only `2826` in the second. Include the fixture reset and same-revision walkthrough link in the handoff. Unit, typecheck, and build results do not replace the live browser walkthrough.

## Historical evidence

The earlier walkthrough at `fd09ed2555e0671d9f57931703f5ceb0da326152` and its focused logs describe the then-tested repair, not this revision. The earlier walkthrough at `e57869bc420e54232d1b0aff620843d93abf206f` is also historical. Historical focused results include 95/125 shared/portal at `c52677a1dc0d9b234581b638ad5ea133eb2694d8`, 124/94 at `90cd75fc8d012c3f8ebac7c480ac796a24b2da84`, 94/63 at `9f60ecf9337985dce614342bd456cea3aa20391a`, 105/75 at `66ff825fa5672f8ff05a5483d01c567e11f2d116`, and 114/188 at `edc64165a5cc0702d2f4a566ab8bd62a596c18d6`. Those logs belong to their listed code SHAs and do not describe this repair. The fresh logs linked above are the current focused results.

## Revision and external status

Tested repair code revision: `a99ee2a763f14ab44a9288ab70239731ca65ad3d`. The existing PR #4438 remained open, and its head matched pushed SHA `92ef04bff710682d7ab9e2b5528551a0fe621059` when checked. GitHub reported `license/cla` successful; that single check is not an overall CI verdict. No new PR was opened.
