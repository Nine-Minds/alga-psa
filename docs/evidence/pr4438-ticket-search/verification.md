# PR #4438 ticket search verification

## Repair behavior

The portal keeps filtering the tickets returned by `useListController` on the client. Ticket number references are normalized by the shared pure helper: a normalized exact loaded number wins by itself; if none exists, every loaded number containing the normalized reference is returned. This applies to marked and unmarked references, including prefixes other than ALGA. The portal checks both `ticket_number` and `source_ticket_number`. Title, status, and priority continue case-insensitive substring matching with the trimmed query.

Punctuated email labels such as `Ticket #...`, `Ticket: ...`, and leading `#` are stripped by the reviewed parser. Bare numeric fragments such as `Ticket 28-26` search for `2826`. An unpunctuated alphabetic form such as `Ticket ALGA-2026-0002826` retains its literal TICKET prefix. Whether that form should be treated as an email label remains an open review question.

The required plan files remain present at `ee/docs/plans/2026-11-19-client-portal-ticket-search-number/{PRD.md,features.json,tests.json}`. They and the board copies under `.alga-dev/plan/` were not changed.

## Local verification

Verified in this checkout after installing the dependencies required by the merged `main` revision:

| Command | Result |
| --- | --- |
| `cd shared && npx vitest run ticketClients/__tests__/ticketReferenceSearch.test.ts` | Passed: 14 tests |
| `cd packages/client-portal && npx vitest run --config vitest.config.ts src/components/tickets/ticketSearchPredicate.test.ts src/components/tickets/TicketList.statusSources.contract.test.ts src/components/tickets/ClientAddTicket.visibility.test.tsx src/actions/client-portal-actions/client-tickets.visibility.test.ts` | Passed: 4 files, 56 tests |
| `cd server && npx vitest run src/test/unit/searchIdentifier.test.ts` | Passed: 6 tests; MSP cleaner behavior unchanged |
| `NODE_OPTIONS=--max-old-space-size=8192 npx nx run @alga-psa/shared:typecheck` | Passed |
| `NODE_OPTIONS=--max-old-space-size=8192 npx nx run @alga-psa/client-portal:typecheck` | Passed |
| `npx nx build @alga-psa/client-portal` | Passed across 55 targets |

The shared and portal regression tests assert row IDs for marked and unmarked `CVB2026-00028`, `CVB2026`, and `TIC0002` searches, both when only a longer containing number is loaded and when an exact number is also loaded. They cover the ALGA email forms (plain, hash-prefixed, padded, `Ticket #` labeled, spaced, and compact), `2826` without an exact `2826` row, a source-number-only portal hit, and trimmed title, status, and priority matching. Unpunctuated `Ticket ALGA-2026-0002826` is asserted to retain the literal TICKET-number behavior; its punctuated counterpart selects ALGA.

The first pre-install verification attempt had missing `mailauth` and `server-only` modules and a default-heap portal typecheck OOM. Dependencies were installed without changing the committed lockfile; all listed commands above then passed. The portal visibility suite that initially failed on `server-only` also passed after installation.

## Publication and review evidence

Current-head publication and CI results must be recorded against the final pushed SHA. A green CLA result or an empty status rollup does not establish that all required checks passed.

Prepare Human Review owns the fresh browser walkthrough, guide and recording for the repaired revision. Lead with CloudVBS partial lookup, exact-match precedence, and a source-number lookup; report the observed row numbers and fixture restoration. Leave the unpunctuated `Ticket <ref>` decision open for review.
