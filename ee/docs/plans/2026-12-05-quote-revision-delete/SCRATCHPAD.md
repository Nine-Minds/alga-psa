# Scratchpad — quote-revision-delete

## Discoveries
- Error text comes from `packages/core/src/server/deletion/deletionValidation.ts`; the blocking count is the `quote_activity` dependency in `packages/core/src/config/deletion/index.ts`.
- Revision activity writers: `Quote.createRevision` (`packages/billing/src/models/quote.ts`) writes `superseded` on the source (metadata `revised_quote_id`, `previous_status` since 2026-10-27) and `created_revision` on the new row. `duplicateQuote` writes `duplicated`; `saveQuoteAsTemplate` writes `created_from_quote`.
- Supersession revokes the source's access links twice in the same transaction with reason `superseded`; `resolve` maps that reason to `{status: 'superseded'}`.
- `superseded` is terminal in `QUOTE_ALLOWED_STATUS_TRANSITIONS`; the only way out is the new system rule.
- `quoteLifecycleEventFor` would have mapped superseded -> sent to `QUOTE_SENT`; now returns null for any transition out of superseded.

## Decisions
- Delete = discard: reinstate the predecessor rather than leave the family with no current version.
- No new public event for reinstatement; open question for the captain.
- Restore all `superseded`-reason links on the predecessor: a quote is superseded at most once at a time, so these are exactly the links live at that supersession.

## Commands
- Unit: `cd server && npx vitest run ../shared/lib/quotes/quoteLifecycleEvents.test.ts ../shared/lib/quotes/quoteStatusWritePaths.contract.test.ts ../packages/core/src/config/deletion/index.test.ts`
- Unit: `cd packages/billing && npx vitest run tests/quote/quoteModelDelete.test.ts`
- DB (needs pgvector Postgres on 5472): `DB_HOST=127.0.0.1 DB_PORT=5472 DB_PASSWORD_ADMIN=postpass123 DB_PASSWORD_SERVER=postpass123 node scripts/run-workspace-db-tests.mjs packages/billing/src/services/quoteAccessLinks.db.test.ts`
- Mutation check: with the old `['created','updated']` list the revision and duplicate DB tests fail with the exact reported message.

## Gotchas
- `.env.localtest` sets DB passwords to `/run/secrets/...` paths; pass real values via env when running DB tests locally.
