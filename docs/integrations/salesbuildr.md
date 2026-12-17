# Salesbuildr integration (Enterprise)

AlgaPSA keeps the companies, contacts, products with prices, and stock levels in
a Salesbuildr account current. The sync is one way, from AlgaPSA to Salesbuildr.
The only thing read back is what is needed to match existing records.

**Nothing here has been exercised against a live Salesbuildr account.** It is
built from Salesbuildr's published API document and tested against the
[Salesbuildr emulator](../../packages/emulators/salesbuildr/README.md). What a
first real account still has to confirm is under
[Verified versus assumed](#verified-versus-assumed).

## Requirements

- Enterprise Edition on the Pro plan or higher. Community Edition shows a notice.
- An internal user with **System settings: Read** to see the card and **Update**
  to change it. Client portal users are refused whatever permissions they hold.
- **Client**, **Contact** and **Service: Read** for the matching mapping tabs, and
  **Inventory: Read** to see stock settings and stock problems. A user limited to
  some clients sees and confirms only those clients and their contacts.

## Set up

1. In Salesbuildr, create a key for the public API.
2. In AlgaPSA, open **Settings → Integrations → Sales & quoting**. Enter your
   address and the key, and save. The address is
   `https://yourcompany.salesbuildr.com`, or
   `https://yourcompany.eu1-salesbuildr.com` for an account in the EU region.
   You can paste the API address from Salesbuildr's documentation as it is;
   a trailing `/public-api` is removed.
3. Select **Test connection**. A passing test turns the integration on and starts
   the first run, which only looks for matches.
4. Select **Load categories** and choose a default Salesbuildr category. New
   products need one. You can also choose one for each AlgaPSA service category.
5. Review **Record mapping**. Confirm matches, point a record somewhere else, have
   it created, or exclude it.
6. Select **Finish setup**. Until then nothing in Salesbuildr is created or changed.

Contacts are matched after setup, because a match needs the linked company. Open
the **Contacts** tab after the first full run to confirm those matches.

### How records are matched

| Record | Matched by |
|---|---|
| Company | A source-system ID that an AlgaPSA migration import recorded for the client, compared with the company's external identifiers. If none matches, the exact name, ignoring case and extra spaces |
| Contact | Email address, within the linked company |
| Product | SKU, against the manufacturer number or the internal product ID |

Several possible matches are all shown; none is picked for you. After setup, a new
record without a match is created, and one with a match waits for your review.

Linking a company replaces its **number** in Salesbuildr. The API requires a
number and does not return the current one, so AlgaPSA sends its own.

## What is sent

| Record | Scope | Notes |
|---|---|---|
| Companies | Active clients, prospects included | Billing location as the address, other active locations as delivery addresses. Delivery addresses typed in Salesbuildr are kept. A client that becomes inactive stops updating |
| Contacts | Active contacts of linked clients | An inactive or deleted contact is marked inactive, never deleted |
| Products | Active products | A deactivated or deleted product is unlisted |
| Services | Off by default | Sent as products. Fixed-fee services are marked monthly, the rest one-time |
| Stock | Products that track stock, except kits | On hand minus reserved minus held, never below zero. Stock kept for a client is not counted |

An empty field in AlgaPSA does not clear the field in Salesbuildr, unless AlgaPSA
filled it earlier.

### Price and currency

The price is the one AlgaPSA would put on its own quote today: the latest
published price dated today or earlier, price books included. The date is
the UTC calendar date, as it is for quotes.

Prices and costs are sent in the tenant's default currency and never converted.

- **No price in that currency, or a retired price:** a new product is not created,
  and a linked one is unlisted. The mapping tab says why. A price of 0 that you
  entered is sent as 0.
- **Cost in another currency:** the product is sent without a cost, and Salesbuildr
  keeps the one it has.
- **No usable cost for stock:** stock is not sent, because Salesbuildr requires a
  cost and 0 would show a false margin. Average cost is used first, then the
  catalog cost.

### Stock by location

By default one total is sent for the locations you select. To send each location
separately, choose that mode and enter the Salesbuildr ID of each location.
Salesbuildr has no way to list them, so ask Salesbuildr for the IDs.

## How the sync runs

- It runs every 5, 10, 15 (default), 20, 30 or 60 minutes, and when you select
  **Sync now**. Each tenant has its own minute, so tenants do not all start together.
- Every run compares every record in scope and sends only what differs. An
  unchanged tenant costs page reads: no request and no write to a record.
- Only one run per tenant is active at a time.
- A run stops after 20 minutes, or sooner when Salesbuildr's limit (500 requests
  in 10 minutes) needs a longer wait than that allows. The next run continues
  there, so a large first load takes several runs.
- A refused record keeps its error and does not stop the others. It is sent again
  when it changes, when you select **Retry**, or after a day.
- Disconnecting deletes the key and the schedule. A run in progress stops within
  about 10 seconds. Links are kept for that account.

### Measured

A full compare of 5,000 products with stock takes about 0.5 seconds in the worker,
with no request to Salesbuildr, on a development machine with a local
database. Expect more on hosted infrastructure, where each of the roughly 100
page queries also pays network time.

## Network access

The sync runs in the **Temporal worker**, so its requests leave from the worker,
not from the web app. If you filter outbound traffic, allow HTTPS (443) to
`yourcompany.salesbuildr.com` (or `yourcompany.eu1-salesbuildr.com` for the EU
region) from both:

| From | For |
|---|---|
| Temporal worker | Every sync, including matching and **Sync now** |
| Web app | **Test connection**, **Load categories** and the search when you choose another record |

A passing connection test therefore does not prove that the worker can connect. If
it cannot, the first run reports that Salesbuildr could not be reached.

Only HTTPS to public addresses is allowed, and redirects are not followed. An
outbound proxy is not supported; the migration-pull proxy settings do not apply.

On the appliance the worker image includes the sync and reads the key from the
tenant-secret store it shares with the web app. No extra setting is needed.

## Known limits

- **Custom hostnames are not supported.** Only addresses directly under
  `salesbuildr.com` and `eu1-salesbuildr.com` are accepted, because the API key is
  sent to that address. Salesbuildr lets an account use its own hostname, and its
  API then answers there too. It is not yet known whether such an account can
  still use `yourcompany.salesbuildr.com`.

- **Product images are not synced.** The published product endpoints have no
  documented image field. They accept a string named `logo` without describing it,
  so AlgaPSA does not send it.
- Webhooks, opportunities, quotes, orders, pricing books, discount groups,
  storefront categories, add-ons and bundles are not part of this integration.
- Nothing is imported from Salesbuildr.
- Merging two clients in AlgaPSA moves the link only when the remaining client has
  none. Merge the two companies in Salesbuildr yourself.

## Verified versus assumed

Verified means that the published document states it and the emulator enforces it.

| Verified | |
|---|---|
| Authentication | The key in an `api-key` header |
| Rate limit | 500 requests in 10 minutes, with `Retry-After` on a 429 |
| Required fields | Name, number and type for a company; every contact field; name and category for a new product; cost and quantity for stock |
| Linking | Updating a record by ID accepts our external identifier |
| Batch size | Up to 100 products |
| Addresses | Each account has its own host under `salesbuildr.com`, or `eu1-salesbuildr.com` for the EU region, with the API under `/public-api`. An unknown host gets Salesbuildr's answer naming both forms |

Assumed, and to be checked with the first real account:

| Assumption | If it is wrong |
|---|---|
| `locationId` is the ID of a Salesbuildr stock location, sent as text. It is undocumented | Stock by location is refused; the total mode still works |
| `externalIdentifiers` is an object of integration name to ID. Only the product example shows it | Companies are matched by name only |
| Our identifier is stored under `public-api`, which another tool on the same API would share. Ours start with `alga-` | Another tool could overwrite our identifier; links still work by ID |
| The company list is an array, or an object with `results` and `total`. The document shows a single company; both are read | The run fails with an unreadable answer |
| Lists serve up to 100 records a page. Shorter pages are read in full | More requests |
| `sort=+name` keeps pages stable while a list is read | A match could be missed and a duplicate created |
| Company types are `customer` and `prospect` | The company is refused |
| Product terms are `one-time`, `month` and `year` | The product is refused |
| A contact write returns no usable body, so the contact is read back by identifier | One extra request for each new contact |
| A new delivery address may carry our own ID, since the document requires one | The company is refused |
| Sending delivery addresses replaces the whole list, so existing ones are sent back | Removed locations would stay in Salesbuildr |
| A batch with one bad product is refused as a whole. Products missing from the answer are sent one by one | None; the single route cannot create duplicates |
| An identifier can be replaced on the old record when you choose another | The new link is refused and shown as already linked |
| `X-RateLimit-Reset` is seconds from now, epoch seconds or epoch milliseconds; all are read | Pacing is off; a 429 is still waited out |
| `country` takes a two-letter code | Addresses show an odd country |
| `eu1` is the only regional domain. Other regions would need another suffix | Such an account cannot connect |
| An account with a custom hostname can still use its `salesbuildr.com` address | Such an account cannot connect |

## For developers

- The sync lives in `ee/packages/salesbuildr`. The worker loads
  `src/lib/job.ts` natively, so nothing reachable from it may import Next.js or a
  server action. `ee/temporal-workflows/scripts/verify-salesbuildr-build.mjs`
  fails the worker build and image otherwise.
- `src/lib/schedule.ts` runs in the web app and must not be imported from `job.ts`.
- Links are rows in `tenant_external_entity_mappings` with integration type
  `salesbuildr` and the host as the realm. `unlinked:<id>` stands in for a
  Salesbuildr ID that does not exist yet.
- To use the emulator, set `SALESBUILDR_API_BASE_URL=http://localhost:4150` on
  **both** the web app and the worker. It is the only way to use plain HTTP, and
  it is never stored or shown.
