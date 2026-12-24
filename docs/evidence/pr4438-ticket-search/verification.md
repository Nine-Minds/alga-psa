# PR #4438 ticket search verification

## Review first

Captain decision: with both `ALGA-2026-0002826` and `TICKET-ALGA-2026-0002826` loaded, bare `Ticket ALGA-2026-0002826` selects only the literal `TICKET-ALGA-2026-0002826` row. The repair keeps this exact-literal precedence when both are loaded; if the literal row is absent, it resolves to ALGA. Explicit `Ticket #ALGA-2026-0002826` always selects ALGA. Please review this dual-row choice first.

## Repair behavior

`shared/ticketClients/ticketReferenceSearch.ts` parses at most one leading label through exclusive branches, canonicalizes separators only for ticket-number comparison, and resolves against the portal's loaded rows. A whitespace-delimited bare `Ticket` plus an alphanumeric identifier considers both the whole literal and stripped payload, preferring the exact literal if loaded. Immediate `TICKET-` identifiers keep their literal meaning. A hyphen joining `NO` or `NUMBER` to its suffix keeps the full identifier literal, including letter-and-digit suffixes such as `ABC123`. A whitespace-delimited undotted named label prefers an exact loaded literal and otherwise uses the payload. A dotted or colon label, or an explicit hash, selects the payload even with a competing literal loaded.

Unmarked and bare `Ticket` numeric queries stay incremental across arbitrary lengths, with one existing literal convention: after bare `Ticket`, a 1900–2099 year followed by seven or more serial digits denotes a full TICKET identifier. For example, `TICKET 2026 0002826` selects only the literal TICKET row. Hash-marked numeric queries require equality. Incomplete ALGA plus 1–10 digits remains incremental. Other mixed letter/digit identifiers require equality, including identifiers ending in a letter. Pure-letter searches remain incremental. Title, status, and priority continue case-insensitive substring matching on the once-trimmed query. The portal continues filtering loaded rows in the browser; MSP search and server queries are unchanged.

The tracked plan files are present at `ee/docs/plans/2026-11-19-client-portal-ticket-search-number/{PRD.md,features.json,tests.json}`. Their existing implementation statuses are preserved. The board copies under `.alga-dev/plan/` were not changed.

## Fresh verification

At code revision `4291cfb27e1a9259e3122175e4039cf5737ad410`, the focused shared suite passed 126 tests and the portal predicate suite passed 205 tests. The three portal status and visibility suites passed 33 tests, and the MSP identifier cleaner passed six tests. See the [portal visibility run](http://100.82.172.57:8174/evidence/4291/visibility.log), [MSP cleaner run](http://100.82.172.57:8174/evidence/4291/msp-cleaner.log), [shared run](http://100.82.172.57:8174/evidence/4291/shared.log) and [portal run](http://100.82.172.57:8174/evidence/4291/portal.log).

The following baseline checks were run against historical code revision `22bc33040a34b0764fe9d43e1e3659f6827556ff`; that commit contains the tested source and regression tests. Their command output is linked below.

| Command | Result |
| --- | --- |
| `cd shared && npx vitest run ticketClients/__tests__/ticketReferenceSearch.test.ts` | 1 file, 122 tests passed ([log](logs/shared-ticket-reference.log)) |
| `cd packages/client-portal && npx vitest run --config vitest.config.ts src/components/tickets/ticketSearchPredicate.test.ts` | 1 file, 201 tests passed ([log](logs/portal-ticket-search.log)) |
| `cd packages/client-portal && npx vitest run src/components/tickets/TicketList.statusSources.contract.test.ts src/components/tickets/ClientAddTicket.visibility.test.tsx src/actions/client-portal-actions/client-tickets.visibility.test.ts` | 3 files, 33 tests passed ([log](logs/portal-status-visibility.log)) |
| `cd server && npx vitest run src/test/unit/searchIdentifier.test.ts` | 1 file, 6 tests passed ([log](logs/msp-identifier-cleaner.log)) |
| `npx nx run-many -t typecheck -p @alga-psa/shared @alga-psa/client-portal` | Both workspace typechecks passed ([log](logs/typechecks.log)) |
| `npx nx build @alga-psa/client-portal` | Passed across 51 targets; see log for cache usage ([log](logs/client-portal-build.log)) |

The shared suite separately exercises parsing and canonicalization. Portal predicate tests assert row IDs with unrelated title, status, and priority values, including all five PRD acceptance forms, padded title text, status and priority, `2826`, `Ticket Number #ALGA-2026-0002826`, short `ABC123` versus `ABC1234`, literal TICKET NO/NUMBER identities, suffix-letter identifiers, and ALGA/TICKET-ALGA precedence and fallback.

The numeric-overlap matrix is covered through the portal predicate. For each of `2826`, `28 26`, and `28-26`, unmarked and bare `Ticket ` forms return only ALGA with the ALGA row alone and return both `alga` and `numeric` when row `2826` is added. `Ticket #` forms return zero with ALGA alone and only `numeric` with both rows.

## Browser evidence

The [current guide](http://100.82.172.57:8174/review-4291.html), [recording](http://100.82.172.57:8174/evidence/4291/walkthrough.webm) and [observed rows](http://100.82.172.57:8174/evidence/4291/browser-results.json) cover code revision `4291cfb27e1a9259e3122175e4039cf5737ad410`. The browser demonstrated email paste through ticket detail, compact and separated references, padded title search, literal NO and NUMBER spellings, rejection with only the short row loaded, recovery with explicit email labels, and dotted and colon label selection alongside separate competing literal rows. The five-ticket Cora Vale baseline and empty search were restored.

### Earlier numeric overlap recording

The [chaptered walkthrough](http://100.82.172.57:8174/evidence/8d93/walkthrough.webm) and [observed results](http://100.82.172.57:8174/evidence/8d93/browser-results.json) were captured at `8d93c4e486f79cc4a654c794845f77906b176527`. The numeric-overlap recording predates the named-label repair documented above.

The development tenant already has a 2826 ticket, so the recording uses isolated 3857 fixtures for numeric overlap. With `ALGA-2026-0003857` and `3857` both loaded, unmarked and bare Ticket searches returned both rows. Hash-marked searches returned only `3857`. With the numeric row absent, unmarked and bare Ticket searches still found ALGA, and hash-marked searches returned zero. All three query families were exercised with contiguous digits, a space, and a hyphen. The [baseline reset](http://100.82.172.57:8174/evidence/8d93/pair.sh) restored the five tickets and empty search.

## Historical evidence

The [81e6392d walkthrough](http://100.82.172.57:8174/review-81e6.html) and its focused results are historical. The earlier walkthrough at `fd09ed2555e0671d9f57931703f5ceb0da326152` and its focused logs describe the then-tested repair, not this revision. The earlier walkthrough at `e57869bc420e54232d1b0aff620843d93abf206f` is also historical. Historical focused results include 95/125 shared/portal at `c52677a1dc0d9b234581b638ad5ea133eb2694d8`, 124/94 at `90cd75fc8d012c3f8ebac7c480ac796a24b2da84`, 94/63 at `9f60ecf9337985dce614342bd456cea3aa20391a`, 105/75 at `66ff825fa5672f8ff05a5483d01c567e11f2d116`, and 114/188 at `edc64165a5cc0702d2f4a566ab8bd62a596c18d6`. Those logs belong to their listed code SHAs and do not describe this repair. The 126 shared and 205 portal results above belong to the latest tested code revision.
