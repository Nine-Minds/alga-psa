# PR #4438 Ticket Search Verification

**Verified code commit:** `515d6047b3f80108185999c817a8c19451478be9` (`515d6047b3`)  
*Note: The follow-up commit updating this document is doc-only; no code or test files were modified after `515d6047b3f80108185999c817a8c19451478be9`.*

## Repaired Behavior

### 1. Active-filter-scoped portal search (`packages/client-portal/src/components/tickets/TicketList.tsx`)
- Client-side filter checks (`response`, `priority`, `myGroups`, and `category` with `categoryAliases` / `retainedCategoryAliases`) are extracted into `passesClientFilters` and evaluated before text/number search.
- When `search.trim()` is non-empty, the search predicate cache key covers `search` plus all active client-side filter values (`response`, `priority`, `myGroups`, and serialized `category`), and the cache memo depends on `[tickets, categoryAliases, retainedCategoryAliases]`.
- On cache miss, `buildTicketSearchPredicate(search, visibleTickets)` is built solely from rows passing `passesClientFilters`. Excluding an exact-number sibling (e.g., `CVB2026-00028` or `2826`) via an active filter no longer suppresses visible containing rows (`CVB2026-00028971` or `ALGA-2026-0002826`). Clearing or re-applying filters invalidates the cache immediately.

### 2. Enforced query classification and bare alphabetic fallback (`shared/ticketClients/ticketReferenceSearch.ts`)
- `TicketSearchQuery` exposes only actively consumed fields (`text`, `reference`, `fallbackReference`, `isHashMarked`, `isCompleteReference`).
- `parseTicketSearchQuery` collapses whitespace around hyphens (`\s*-\s*` -> `-`) before branch classification so hyphenated forms (`TICKET-ALGA-...`, `TICKET -ALGA-...`, `TICKET- ALGA-...`) never enter the space-delimited bare `Ticket <ref>` branch.
- Exclusive leading-label branches consume at most one label:
  1. `Ticket #...` (`isHashMarked = true`, `fallbackReference = null`)
  2. `#...` (`isHashMarked = true`, `fallbackReference = null`)
  3. Named punctuated `Ticket:` / `Ticket No.:` / `Ticket No. #` / `Ticket Number #` (`isHashMarked = (delimiter === '#')`, `fallbackReference = null`)
  4. Bare `Ticket <payload>`:
     - Bare numeric (`Ticket 2826`, `Ticket 28-26`, `Ticket 28 26`), excluding full year+serial shapes (`TICKET 2026 0002826`): strips `Ticket `, sets `isHashMarked = false`, `fallbackReference = null`.
     - Bare alphabetic reference with digits (`Ticket ALGA-2026-0002826`, `ticket alga 2026 0002826`, `Ticket ALGA20260002826`, `Ticket ABC123`, `Ticket ABC-123`, `Ticket ABC 123`), excluding unpunctuated `No.` / `Number.`: preserves literal `reference` (`ticket<ref>`) and sets `fallbackReference` to the stripped `<ref>`.
     - Other bare `Ticket ...` (including `TICKET 2026 0002826`, `TICKET NO 2026 0002826`, `Ticket No 2826`, `Ticket Number ...`, and plain prose without digits): stays literal with `fallbackReference = null`.
  5. Unmarked: stays literal with `fallbackReference = null`, `isHashMarked = false`.
- `resolveTicketNumberMatches` sets `preferExact = query.isHashMarked || query.isCompleteReference`:
  - When `preferExact` is `false` (unmarked digits like `2826` and bare numeric `Ticket 2826` / `Ticket 28-26` / `Ticket 28 26`), every loaded number containing `query.reference` is returned (both `2826` and `ALGA-2026-0002826` when both are loaded).
  - When `preferExact` is `true`, exact `query.reference` wins first, then exact `query.fallbackReference` (preventing a longer literal `TICKET-...` row from hijacking a solo `ALGA-...` or `ABC123` exact match), then normalized substring against `query.reference`, and finally normalized substring against `query.fallbackReference`.
- `packages/client-portal/src/components/tickets/ticketSearchPredicate.ts` resolves both `ticket_number` and `source_ticket_number` through `resolveTicketNumberMatches` and matches `title`, `status_name`, and `priority_name` with trimmed case-insensitive substring matching.

### 3. Plan & evidence hygiene
- All 8 stale committed log files under `docs/evidence/pr4438-ticket-search/` were deleted in `515d6047b3f80108185999c817a8c19451478be9`, leaving only this file tracked in the folder.
- Committed plan files under `ee/docs/plans/2026-11-19-client-portal-ticket-search-number/{PRD.md,features.json,tests.json}` remain intact, and `.alga-dev/plan/` is untouched.
- MSP identifier search logic (`shared/ticketClients/searchIdentifier.ts`) was not modified.

## Verification Results on `515d6047b3f80108185999c817a8c19451478be9`

All commands below were executed on a clean working tree at `515d6047b3f80108185999c817a8c19451478be9`:

| Command | Result |
| --- | --- |
| `cd shared && npx vitest run ticketClients/__tests__/ticketReferenceSearch.test.ts` | Passed: 1 file, 65 tests (0 skipped, 0 failed) |
| `cd packages/client-portal && npx vitest run --config vitest.config.ts src/components/tickets/ticketSearchPredicate.test.ts src/components/tickets/TicketList.categoryFiltering.test.tsx src/components/tickets/TicketList.searchFiltering.test.tsx src/components/tickets/TicketList.statusSources.contract.test.ts src/components/tickets/ClientAddTicket.visibility.test.tsx src/actions/client-portal-actions/client-tickets.visibility.test.ts` | Passed: 6 files, 114 tests (0 skipped, 0 failed) — `ticketSearchPredicate.test.ts` (68), `TicketList.categoryFiltering.test.tsx` (2), `TicketList.searchFiltering.test.tsx` (3), `TicketList.statusSources.contract.test.ts` (2), `ClientAddTicket.visibility.test.tsx` (2), `client-tickets.visibility.test.ts` (37) |
| `cd server && npx vitest run src/test/unit/searchIdentifier.test.ts` | Passed: 1 file, 6 tests (0 skipped, 0 failed); MSP cleaner unchanged |
| `NODE_OPTIONS=--max-old-space-size=8192 npx nx run @alga-psa/shared:typecheck` | Passed (`@alga-psa/shared:typecheck`) |
| `NODE_OPTIONS=--max-old-space-size=8192 npx nx run @alga-psa/client-portal:typecheck` | Passed (`@alga-psa/client-portal:typecheck`) |
| `npx nx build @alga-psa/client-portal` | Passed across 55 targets (`@alga-psa/client-portal` and 54 dependency tasks) |

## Open Review Question (Q1)

When both a literal `TICKET-ALGA-2026-0002826` row and an `ALGA-2026-0002826` row are loaded simultaneously, unpunctuated `Ticket ALGA-2026-0002826` currently preserves literal precedence and selects `TICKET-ALGA-2026-0002826` (while `Ticket #ALGA-2026-0002826` selects `ALGA-2026-0002826`, and solo `ALGA-2026-0002826` resolves cleanly via `fallbackReference`). Whether dual-row unpunctuated `Ticket <ref>` should keep literal precedence or always strip `Ticket ` remains open for human review.

## Prepare Human Review Handoff (Finding 5)

No live browser recording or review pack edits were run during Draft Implementation (app server remained stopped). Prepare Human Review should capture a fresh browser walkthrough against the repaired revision covering:

1. **Numeric overlap matrix:** Exact numeric row (`2826`) both absent and present alongside a longer trailing-digit row (`ALGA-2026-0002826`) across unmarked digits (`2826`), bare `Ticket` digits (contiguous `Ticket 2826` and split `Ticket 28-26` / `Ticket 28 26`), and hash-marked `Ticket #` digits (`#2826`, `Ticket #2826`, `Ticket #28-26`, `Ticket #28 26`).
2. **Unpunctuated `Ticket ALGA-...`:** Verified with a solo `ALGA-2026-0002826` row loaded (resolves to `ALGA-2026-0002826`) and with both `TICKET-ALGA-2026-0002826` and `ALGA-2026-0002826` loaded (demonstrates literal precedence vs. punctuated `Ticket #ALGA-2026-0002826`).
3. **Active-filter-scoped partial ticket-number search:** Searching a partial reference (`CVB2026-00028`) while an active filter (priority or category) excludes the exact-number sibling (`CVB2026-00028`) confirms the visible containing row (`CVB2026-00028971`) is returned, and clearing/re-applying the filter updates results cleanly.
