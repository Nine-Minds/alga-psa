# QuickBooks Online bulk mapping: batch item checks and recover from failed requests

- Card: a49af525-a92c-4b1f-8812-b68d21e5120f
- PSA ticket: alga-2026-0003927
- Branch: `codex/seattle-a49af525-a92c-4b1f-8812-b68d21e5120f`, based on `f7762470d7`

## What is wrong today

**Server.** `createExternalEntityMappings` runs `createMappingRow` for each row in turn. Inside the row's `withTransaction`, it takes `lockQboItemTargets` and then calls `assertQboRemoteEntityExists`, which calls `qboClient.read('Item', id)`. The first row can also create the QBO client and refresh its token there. A batch of N rows makes N sequential Intuit requests, each while holding a DB connection and an advisory lock.

**Client.** Three things go wrong when the request rejects:

1. `handleBulkSave` never reaches `loadData({ silent: true })`.
2. `handleSaveAll` marks every row failed with the raw message. A reload alone would not fix this, because the Status cell shows `rowErrors` ahead of `mappedTo`. Committed rows would still show an error.
3. If the reload also fails, which is likely during an outage, `loadData` calls `setError`. The view then returns only the error text, unmounting the grid and losing the user's edits. This happens even for silent reloads.

## Decisions

| Question | Decision |
| --- | --- |
| `Id IN (...)` or full catalog? | Query only the batch's distinct ids. Cost follows batch size, and there is no paging to skip a row. |
| Reuse `itemCache` from `qboActions.ts`? | No. It is up to 60 seconds old and holds active items only. The save check must be live. |
| Client-side chunking? | Deferred. See "Client-side chunking". |
| Single create and update? | Unchanged: one live `read` per call. |
| Who reloads after a failure? | `handleBulkSave` only. The grid has no `loadData`, and a second reload would be redundant. |

## Server changes

File: `packages/integrations/src/actions/externalMappingActions.ts`

### 1. Add batched item lookup to `RemoteCatalogs`

- `prefetchQboItems(tenant, realm, ids)`: loads the ids and remembers the outcome of each. It never rejects.
- `qboItemExists(tenant, realm, id)`: returns the remembered outcome, or rethrows the remembered failure. Without a prefetch it falls back to `read('Item', id)`, so single create and update behave as they do now.

The prefetch query is:

```sql
SELECT Id FROM Item WHERE Id IN ('10', '12') AND Active IN (true, false) MAXRESULTS 1000
```

- **`Active IN (true, false)` is required.** QBO queries return active items only by default, but `read` also finds inactive ones. Without it, mappings accepted today would be rejected. `qboItemImportService.ts` already uses this filter.
- **`MAXRESULTS` is required.** The default is 100 and the maximum is 1,000, so a larger chunk would lose rows and report them missing.
- **200 ids per query.** `query()` sends a GET, so URL length is the practical limit. 200 encoded ids take about 4 KB.
- **Only numeric ids are sent** (`/^\d+$/`). Other values are recorded as missing. This prevents query injection and stops one bad id from failing its whole chunk.
- Ids are deduplicated, since several services may share one item. Returned ids are compared as strings.
- Chunks run in sequence. After one fails, the remaining chunks reuse that failure instead of calling Intuit again.

### 2. Prefetch in `createExternalEntityMappings`

After the realm checks and before the row loop, group eligible QBO rows by trimmed realm and `await catalogs.prefetchQboItems(...)`. Eligible rows are `service` and `DISCOUNT_MAPPING_ENTITY_TYPE` with both ids present and no realm failure. No transaction is open at this point.

### 3. Use the result in `assertQboRemoteEntityExists`

For those two entity types, call `catalogs.qboItemExists` instead of `qboClient.read`. Keep the check at its current place in `createMappingRow`. In bulk it is now an in-memory lookup, so this preserves:

- the order of errors: local ownership, then missing item, then duplicate mapping
- the exact message `QuickBooks Item <id> does not exist in the connected company.`
- the generic "Unable to save mapping" error when Intuit fails

`lockQboItemTargets`, the conflict queries, relinking, audit and per-row transactions do not change. The lock protects the set of mappings on an item, not the remote record, so checking the item earlier does not weaken it.

`service_category` also maps to `Item`, but keeps using `read`. The bulk screen never sends it, and category results from queries have not been checked.

## Client changes

### 4. `AccountingMappingModuleView.tsx`

**`loadData`** returns the fresh mappings, or `null` on failure. When a silent reload fails, it sets a separate `reloadError` and leaves the grid mounted. The bulk view shows that as an inline alert with a Reload button, and a later successful load clears it. Non-silent loads keep the current full error state.

**`handleBulkSave`** catches the save error and reloads in `finally`. After a rejected save it returns one result per input instead of rethrowing:

- **Saved:** the fresh mappings contain the Alga entity with the same target. Compare using `externalTarget.optionIdForMapping` where the module has one, otherwise `external_entity_id`.
- **Not confirmed:** everything else, including an entity now mapped to a different target. These rows get the mapped error message.

If the reload fails too, every row is unconfirmed. When the save resolves normally, the server's per-row results are used unchanged.

This code is shared, so Xero and the CSV modules get the same recovery. Their successful saves do not change.

### 5. Error message

Add `bulkSaveErrorMessage.ts` beside the grid. It recognises:

- a `TypeError` with `Failed to fetch` (Chrome), `NetworkError when attempting to fetch resource.` (Firefox) or `Load failed` (Safari)
- `An unexpected response was received from the server.`, which Next.js throws when a gateway returns an HTML 502, 503 or 504 page

These become `integrations.accounting.bulk.status.connectionLost`:

> The connection was lost or timed out before this row was confirmed. Wait a minute, then save again. Rows already saved will show as mapped.

All other errors, such as permission errors, keep `getErrorMessage`. Next.js uses a plain-text gateway body as the error message, so those are not recognised; confirm what the production gateway returns. The shared `getErrorMessage` stays as it is because many other screens use it.

Add the string to `msp/integrations.json` for all ten languages, and regenerate `xx` and `yy` with `scripts/generate-pseudo-locales.cjs`.

### 6. `AccountingMappingBulkGrid.tsx`

`handleSaveAll` keeps its `catch` as a fallback and uses the new helper there. No other logic changes: `ok: true` rows already clear their edits and show Saved, and failed rows keep their edits and selection for a retry.

`qboLiveMappingModules.ts` needs no change. `createManyMappings` already sends one request and returns results per row.

## Client-side chunking

Deferred. Ryan's 63 rows took 17.4 s, about 276 ms per row, but we have not measured how much of that was Intuit. The remaining time is the transaction, audit writes and event publishing.

Log row count, prefetch time and total time once per batch. Add chunking if a 200-row save still takes more than 30 s. It would go in `handleBulkSave`, so the grid would not change.

## Out of scope

- The ISP block behind Ryan's one-row screenshot
- Xero validation and catalogs
- Tax code and payment term reads. These still run one `read` per row inside the row's transaction, but take no item lock. Their lists are short, and AST pseudo codes `TAX` and `NON` make no Intuit request.
- Single create and update, item import, exports and sync
- Retry or timeout changes in `QboClientService`

## Risks

| Risk | Handling |
| --- | --- |
| Intuit's documentation page did not load, so `Id IN (...)` is unconfirmed. The repo has no existing use of it. | Run the query against a sandbox company first, including an inactive item. If it fails, page through `SELECT Id FROM Item WHERE Active IN (true, false)` behind the same two functions. |
| One Intuit 429 or 503 now fails up to a whole batch, where before it failed one row. | Rows fail with the existing "try again" error and nothing is written for them. Far fewer requests makes throttling (500 per minute per company) less likely. |
| The server keeps saving after the browser loses the connection. | The reload is a snapshot, so the message says "not confirmed" and asks the user to wait. Retrying a row that has since been saved returns the existing duplicate error, and the reload shows it as mapped. |
| Another user maps the same service at the same time. | Conflict checks and unique indexes still decide. A different target is never reported as Saved. |
| An item is removed or made inactive between the check and the insert. | This gap exists today because the lock does not cover QuickBooks. It grows from one row to one batch. Inactive items are still accepted. |
| `getExternalEntityMappings` caches for 30 s per server process. | The saving process clears its cache after each row. Another replica could briefly return old rows, as it can today. |
| Intuit hangs, because the client sets no request timeout. | The wait no longer holds a DB connection or lock. |

## Tests

**`externalMappingActions.bulk.test.ts`** (add a `query` mock)

1. 63 rows make one `query` call and no `read('Item')` calls. The query has the `Active` filter and `MAXRESULTS`.
2. During `query` and `QboClientService.create`, no transaction is open and no lock has been taken.
3. 201 distinct ids make two queries. Repeated ids are sent once.
4. A missing item fails only its own row with the exact current message. A non-numeric id does the same and is never sent.
5. A failed query fails its rows with the generic error, is not repeated per row, and writes nothing.
6. An unknown local service with a missing item still reports the local error first.
7. Discount rows are batched. Tax codes, AST pseudo codes and payment terms behave as before.
8. Single create still calls `read` once and never `query`.

Update the existing test that expects three `read` calls. Keep its lock assertions.

**`externalMappingActions.db.test.ts`**

9. A mixed QBO batch (valid, missing item, already mapped) commits only the valid row and its audit entry.
10. Two services in one batch can still share an item. This existing test needs a `query` mock and numeric ids.

**`AccountingMappingModuleView.bulk.test.tsx`**

11. The save rejects with `TypeError('Failed to fetch')` and the reload shows some rows committed. Those rows show Saved, the rest show the new message, and the raw text appears nowhere.
12. The save and the reload both fail. The grid, edits and selection remain, and the reload alert appears.
13. A row now mapped to a different target is not shown as Saved.
14. A permission error keeps its own message.
15. A multi-kind module does not confuse `item:200` with `account:200` during recovery.

**`bulkSaveErrorMessage.test.ts`**: each recognised message, plus an ordinary error left unchanged.

Run the integrations test suite, its typecheck and `npm run test:i18n`. Then bulk-save 60 or more items against a sandbox company, and repeat with the connection cut partway through.

## Order of work

1. Confirm the query in a sandbox.
2. Server change with tests 1–10.
3. Client recovery, message and translations with the remaining tests.
4. Manual check, then record batch timings and settle the chunking question.
