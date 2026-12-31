# Salesbuildr 1/3: connect, push clients, contacts, products, stock

An Enterprise tenant can connect a Salesbuildr account, and AlgaPSA then keeps its
companies, contacts, products with prices, and stock levels current. One way only.
Webhooks, opportunities, quotes and orders are cards 2 and 3.

**No live Salesbuildr account was used.** See "Assumed" below.

## How it works

- **Settings → Integrations → Sales & quoting.** Connect and test, review the proposed
  matches, then finish setup. Nothing is written to Salesbuildr before that.
- **The sync runs natively in the Temporal worker**, for the schedule and for "Sync now".
  It is not forwarded to the web app, whose own entry for the job refuses to run it.
- Each run compares every record by hash and sends only what differs. A run lasts at
  most 20 minutes and leaves a cursor. One run per tenant.
- The price is the one AlgaPSA would quote today. The rule moved out of `quoteItem.ts`
  so both use the same code.

Setup, limits and network access: `docs/integrations/salesbuildr.md`.

## Shared code touched

| Change | Effect on existing users |
|---|---|
| `quoteItem.ts` calls the extracted price rule | None intended; the existing quote suites pass unchanged |
| `convergeSchedule` accepts any job data | Type only |
| The `rmm-polling-reconcile` tick also converges Salesbuildr schedules | Runs after RMM with its own error handling; neither stops the other |
| `salesbuildr` is a reserved inbound webhook name | New webhooks cannot use it |
| The client merge preview skips rows that hold no Salesbuildr link yet | Only affects Salesbuildr rows |
| `verify-migration-build` shares its graph check with the new Salesbuildr one | Same checks as before |

## Evidence

- **Built worker, no web app running:** own Temporal, Postgres and emulator. First load of
  5,000 products with stock, 20 companies and 20 contacts completed. One changed price
  sent one request.
- **Full compare of 5,000 products with stock: about 0.5 s** in the worker, no requests.
  Local database, so hosted runs will be slower.
- **Cancel:** no request was sent after the run stopped, which took 23 s; the cursor was
  kept. The first version kept sending because of the SDK's heartbeat throttling, so the
  heartbeat timeout is now 30 s.
- **Production worker image** built locally: the load check passes inside it, and its
  HTTPS transport reached Salesbuildr's public documentation page.
- **Real Postgres:** 26 end-to-end tests and 7 price-parity tests. **Real Citus 12.1:** the
  migration stopped before distribution and re-run, then every sync and screen query.

Not done: no browser check of the settings screen. It is covered by render tests only.

## Assumed from the published document

- `locationId` is a Salesbuildr stock location ID, sent as text. No endpoint lists them.
- `externalIdentifiers` on a company is an object of integration name to ID, with ours
  under `public-api`, a slot another tool on the same API would share.
- The company list is an array or `{ results, total }`. Page size of 100 is accepted, and
  `sort=+name` keeps pages stable.
- Company types `customer` and `prospect`; product terms `one-time`, `month`, `year`.
- Contact writes return no usable body.
- A new delivery address may carry our own ID, and sending addresses replaces the list.
- A batch with one bad product is refused as a whole.
- An identifier can be replaced on the old record when an admin picks another one.
- `X-RateLimit-Reset` is seconds from now or an epoch time.
- `country` takes a two-letter code.
- `logo` on products is undescribed, so **product images are not synced**. A question for
  Salesbuildr.

## Worth knowing

- Linking a company replaces its number in Salesbuildr: the API requires one and never
  returns the current one. The mapping screen says so.
- The connection test, category list and record search leave from the web app; all syncing
  leaves from the worker. Customers who filter outbound traffic must allow both.
- The tenant foreign-key snapshot on main already lacks four rows of other tables and has
  16 out of order. Only this table's row was added here.
