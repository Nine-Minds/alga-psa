# Salesbuildr integration (Enterprise)

AlgaPSA keeps the companies, contacts, products with prices, and stock levels in
a Salesbuildr account current. Two features work in the other direction, and both
are off until an admin turns them on:

- **Orders.** A quote that a client orders in Salesbuildr becomes an accepted quote
  in AlgaPSA, with a sales order or ticket materials, a draft contract and a won
  opportunity.
- **Opportunities.** The stage, the outcome and the amounts are kept the same on
  both sides.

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
- **Billing: Read** to see the orders. A user limited to some clients sees and decides
  only the orders of those clients; an order of a company that is not linked is shown
  only to users without such a limit. Turning order import on needs more, see
  [Who creates the records](#who-creates-the-records). **Opportunities: Read** to see the opportunities, **Update** to
  turn the two-way sync on or to settle a conflict, and also **Create** when
  opportunities that start in Salesbuildr are created in AlgaPSA.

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
| Opportunity | Name, within the linked company, while the two-way sync is on |

Several possible matches are all shown; none is picked for you. After setup, a new
record without a match is created, and one with a match waits for your review.

Linking a company replaces its **number** in Salesbuildr. The API requires a
number and does not return the current one, so AlgaPSA sends its own.

## Orders

Turn on **Import orders from Salesbuildr** in the sync settings. An order is a quote
that Salesbuildr marks as ordered; an approval alone is not enough. The quote is read
right before the import, and again before every retry, so an order that has been
cancelled, declined or has expired by then is not imported. The import adds
the quote as accepted, with the client's PO number and approver, and then creates
what the settings say:

| Setting | Choices | Default |
|---|---|---|
| One-time products | A draft sales order, materials on a new ticket for each order, or nothing | Draft sales order |
| Recurring lines | A draft contract, or nothing | Draft contract |
| Mark the linked opportunity as won | On or off. Needs the two-way sync of [opportunities](#opportunities), which is what links them | On |
| Create products that AlgaPSA does not have | On or off; needs a service type | Off |

What is not created, such as one-time labour or a line without a product, stays on
the quote. The list names how many lines that is, and you can invoice them from there.

- **Every order is imported once**, however often Salesbuildr announces it. A quote that
  changes in Salesbuildr after its import does not change AlgaPSA.
- **Nothing is guessed.** The company and the products are found by their links, and an
  unlinked product also by its manufacturer number. An unknown company or product, a
  quantity that is not a whole number, a billing term the import does not support, or a
  recurring line without a product stops the order. One-time, weekly, monthly, quarterly,
  half-yearly and yearly lines are supported; terms of several years, trials and
  activations are not. The **Orders from Salesbuildr** list says what is
  wrong. Fix it and select **Retry**, or select **Ignore**.
- **A product is created once.** When you allow new products, AlgaPSA links the one it
  creates to the Salesbuildr product, so later orders use it. It has no catalog price, and
  until you set one the mapping tab shows that and nothing is sent: the product in
  Salesbuildr stays on sale as it is. With a price, it is kept up to date like any other
  linked product. An excluded product is not sent, but orders still find it.
- **Amounts** are taken in the currency of the Salesbuildr account. A discount on the
  whole quote is kept as a discount. AlgaPSA quotes hold whole percentages only, so a
  discount such as 12.5% is stored as the amount it takes off. When the totals on both
  sides do not agree, the order is imported and marked for a check.
- **A setup fee** becomes a one-time line of its own. Its name, and the text of a ticket
  opened for the order, are in the customer's language.
- **An order in the list that was cancelled before its import** is marked as ignored. When
  the client places it again, it is not imported by itself. Select **Import after all** in
  the list to bring it in.
- **Salesbuildr is told the result.** The next sync marks the quote there as imported or
  shows the reason.

Orders placed before you turn the import on are not imported. After you disconnect and
connect the same account again, orders placed in between are.

### Another Salesbuildr account

When you save a different address, order import and the two-way sync of opportunities
are turned off, and the screen says so. Turn them on again after setup: orders placed in
that account before then are not imported.

### Who creates the records

Orders and opportunities are created under the name of the admin who turned the
feature on. The settings show who that is. If that person leaves or loses the
permissions, orders wait with a message and opportunities stop changing in AlgaPSA.
Another admin with the permissions takes over by saving the settings.

For orders, that person needs **Billing: Read**, **Create** and **Update** and
**Opportunities: Update**, because an order can name an opportunity. The settings can add
**Ticket: Create** for order tickets and **Service: Create** for new products. The import
cannot be turned on without them. If one is missing later, or a new setting needs one more,
the settings name the person and the next admin who saves takes over. Orders that waited
can then be retried; none is lost.

## Opportunities

Turn on **Sync opportunities both ways**. Select **Load stages** first and choose a
Salesbuildr stage for each AlgaPSA stage. Salesbuildr does not list its stages, so they
are taken from the opportunities you have there. A stage without a counterpart is
not synced, and the record says so.

| Item | Direction |
|---|---|
| Name, company, contact, expected close date | AlgaPSA to Salesbuildr |
| Stage and outcome: open, won or lost | Both |
| Monthly and one-time amounts | Both. The one-time amount in Salesbuildr is AlgaPSA's one-time and hardware amounts together; the hardware part is kept when a change comes back |

- An existing opportunity is matched by its name within the linked company and waits
  for your review. Without a match, an open AlgaPSA opportunity is created in Salesbuildr.
- An open opportunity that starts in Salesbuildr is created in AlgaPSA when its company
  is linked and no opportunity there has its name. You can turn this off.
- **A deal closed on one side only** is offered as a match too, marked as won or lost, so
  it does not come back as a new open deal. **Confirm** links the two, and the different
  outcome is then a [conflict](#change-detection-and-conflicts) for you to decide. If they are
  different deals, select **Create in Salesbuildr**, or **Keep separate** when the AlgaPSA
  opportunity is the closed one. The other deal is then added where it is missing. When
  AlgaPSA has several closed deals of that name, only the latest is offered.
- **Exclude** keeps an AlgaPSA opportunity out of the sync, and with it every unlinked
  Salesbuildr opportunity of the same name and company: neither is copied to the other side.
- An opportunity lost in Salesbuildr gets the loss reason **Other** in AlgaPSA, with
  Salesbuildr's reason and details in the notes.
- When an order and the win of its opportunity arrive together and the order is set to win
  it, the order goes first. A draft contract from an order is recorded on the opportunity
  whichever of the two came first.
- Winning in Salesbuildr runs AlgaPSA's own checks for winning. If one refuses, the
  opportunity stays open and is flagged with the reason.
- When an accepted quote sets the amounts on one side, that side's amounts are used
  and nobody is asked. When quotes set them on both sides, the amounts are not synced.
- Amounts from an accepted quote are after its discounts. A recurring line that is not billed
  monthly counts with its monthly share: 1,200 a year is 100 a month.
- Opportunities whose quote was accepted before AlgaPSA worked this way keep their old
  amount, and the sync would send it to Salesbuildr. The amount is too high when the quote
  had a discount. The monthly amount is also too high when the quote had a quarterly,
  half-yearly or yearly line, and too low when it had a weekly one. Check those opportunities
  before you turn the two-way sync on. The amounts are worked out again only when a quote on
  the opportunity is accepted, linked or unlinked.
- Amounts in different currencies are not synced.

### Change detection and conflicts

Each link stores the values both sides last agreed on, for the stage and outcome and
for the amounts separately. A sync compares them with the current values:

- A change on one side is applied to the other. AlgaPSA's own writes are read back
  and stored as agreed, so they do not return as changes.
- Changes to different items on each side are both applied.
- The same change on both sides needs nothing.
- When both sides changed the same item to different values, it is a **conflict**.
  Nothing is written to either side for that item. The rest of the opportunity stays
  in step.
- Two records that are linked for the first time and differ are a conflict too.
- When Salesbuildr refuses what AlgaPSA sends, the opportunity shows the reason, and
  changes made in Salesbuildr are still applied.

Conflicts are counted in the sync results. Find them under **Record mapping**, in the
**Opportunities** tab, with the filter **To review**. **Review** shows both sides, and you
choose for each item:

| Choice | What happens |
|---|---|
| Keep AlgaPSA | The AlgaPSA value is written to Salesbuildr |
| Keep Salesbuildr | The Salesbuildr value is written to AlgaPSA, under your name. A loss asks for the AlgaPSA loss reason |
| Leave both as they are | Nothing is written. The difference is accepted until one side changes again, and that change is then applied |

The choice is carried out by a sync that starts right away. If either side changed
after you looked, the choice is dropped and the opportunity is shown again.

A choice that cannot be carried out is disabled, with the reason. AlgaPSA does not
reopen a closed opportunity, and Salesbuildr's API cannot reopen one either.

## Webhook

With a webhook, orders and opportunity changes arrive within moments. Without one, or
when a delivery is lost, the next scheduled sync finds them.

Salesbuildr has no API for webhooks, so you add it by hand:

1. In AlgaPSA, select **Set up webhook** in the Salesbuildr settings. The card shows the
   address, the events, a header name and a secret.
2. In Salesbuildr, open **Settings → Webhooks** and create an endpoint with that
   address and those events: `quote.ordered`, `opportunity.created`,
   `opportunity.updated` and `opportunity.status_changed`.
3. Add a custom header with the name `x-alga-webhook-secret` and the secret as its value.

The card then shows the last delivery. Salesbuildr does not sign its webhooks, so the
secret is the only proof of the sender. A delivery with a wrong or missing secret is
refused and the card says when. **Replace secret** makes a new one; deliveries are
refused until Salesbuildr has it.

AlgaPSA takes only the event name and the record ID from a delivery. The record itself
is always read from the Salesbuildr API with your key.

Changing the address of the account or disconnecting deletes the secret. Remove the
webhook in Salesbuildr yourself.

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
  unchanged tenant costs page reads: no request and no write to a record. Order import
  and the two-way sync each add one or two requests to look for news.
- Only one run per tenant is active at a time.
- A run stops after 20 minutes, or sooner when Salesbuildr's limit (500 requests
  in 10 minutes) needs a longer wait than that allows. The next run continues
  there, so a large first load takes several runs.
- When orders or opportunities cannot be read, clients, contacts, products and stock are
  still sent. The run ends as failed, and the table shows which part it was. Opportunities
  that could not be read are not written to in that run.
- A refused record keeps its error and does not stop the others. It is sent again
  when it changes, when you select **Retry**, or after a day.
- A webhook, **Retry** and a decided conflict start a short run. It reads what is new
  and syncs opportunities, and leaves the other records to the schedule. It does not clear
  the failure of an earlier full run.
- Orders and opportunities that were read are written to AlgaPSA by the web app, in
  a job that follows the sync. A technical failure is tried again on later syncs, up to
  five times. After that an order stays in the list as failed, and the sync status names the
  opportunities. Select **Retry** for either.
- Approved quotes that are not ordered yet are looked at again for 30 days.
- Disconnecting deletes the key, the webhook secret and the schedule. A run in progress stops within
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
| Web app | **Test connection**, **Load categories**, **Load stages** and the search when you choose another record |

The webhook is the only inbound connection. It needs the web app to be reachable from
the internet over HTTPS at `/api/webhooks/salesbuildr`. If you cannot allow that,
leave the webhook out; the scheduled sync finds the same orders and changes.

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
- **Closed opportunities are not reopened**, on either side. Reopen it on the side where
  it was closed. Only open opportunities are created on the other side, and two that are
  both closed are not linked.
- **No loss reason is sent.** Salesbuildr's API marks an opportunity as lost without one.
- Materials of an order go to a new ticket, not to a project.
- Salesbuildr's `order.*` events are not used, because its API has no orders to read.
- A quote approved before the import was turned on is only imported when its order
  arrives by webhook.
- Companies, contacts and products are never imported from Salesbuildr, except a
  product that an order needs, when you allow it.
- Quotes that are not ordered, pricing books, discount groups, storefront categories,
  add-ons and bundles are not part of this integration.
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
| Webhooks | Set up in the portal only, with custom headers and no signature. Any 2xx answer is accepted; otherwise 3 retries, starting after 2 seconds |
| Webhook content | The event, an event ID and the ID of the quote or opportunity under `metadata` |
| Quotes | `GET /quote/approved` by approval time, `GET /quote/{id}` with lines, totals, discount, PO number and approvers. Line prices are in the account's currency |
| Opportunities | Updating needs no field and cannot change the outcome; winning and losing are separate calls by external identifier, without a reason |
| Order result | `PUT /sync-state/quote/{id}` with `ok` or `error`, not counted against the rate limit |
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
| An ordered quote is in the approved list with the status `ordered` | The schedule misses orders until one webhook teaches it the account's name for that status. An account that leaves ordered quotes at `approved` gets no orders imported |
| The ID in a webhook can be read through the API | Deliveries are accepted and nothing is read; the schedule finds the record |
| The configured header arrives unchanged | Every delivery is refused and the card says so |
| A line's `price` is the unit price after the line discount | The totals do not agree and the order is marked for a check |
| A line's `term` is `one-time`, `week`, `month`, `quarter`, `6-month` or `year`. The document lists these for writing a product; for a quote it only says text | The order waits with that reason |
| `statusId` of an opportunity is `won`, `lost` or `open`. The closing dates are used for any other value | An outcome is read wrongly |
| Opportunities can be listed by `-updatedDate`. The order is checked on every page | The whole list is read on every sync |
| An opportunity update keeps the fields it leaves out. The record is read back after each update | AlgaPSA notices, restores the values and sends every field from then on |
| Winning or losing an opportunity that is closed already is refused or harmless | The record is read back, and a difference is shown as a conflict |
| `eu1` is the only regional domain. Other regions would need another suffix | Such an account cannot connect |
| An account with a custom hostname can still use its `salesbuildr.com` address | Such an account cannot connect |

## For developers

- The sync lives in `ee/packages/salesbuildr`. The worker loads
  `src/lib/job.ts` natively, so nothing reachable from it may import Next.js or a
  server action. `ee/temporal-workflows/scripts/verify-salesbuildr-build.mjs`
  fails the worker build and image otherwise.
- Orders and opportunities are applied by the `salesbuildr-apply` job in the web app
  (`ee/server/src/lib/integrations/salesbuildr/applyInbound.ts`), because the quote
  import and the rules for winning an opportunity cannot load in the worker. The worker
  forwards the job. Orders use the shared import described in
  [Quoting system](../billing/quoting-system.md).
- What was read is kept in `salesbuildr_inbound_records`, one row for each quote or
  opportunity, reduced to the fields that are used. The customer's share link, which
  opens a quote without a login, is never stored.
- `src/lib/opportunityReconcile.ts` decides every push, pull and conflict. The worker,
  the apply job and the review dialog all use it.
- `src/lib/schedule.ts` runs in the web app and must not be imported from `job.ts`.
- Links are rows in `tenant_external_entity_mappings` with integration type
  `salesbuildr` and the host as the realm. `unlinked:<id>` stands in for a
  Salesbuildr ID that does not exist yet.
- To use the emulator, set `SALESBUILDR_API_BASE_URL=http://localhost:4150` on
  **both** the web app and the worker. It is the only way to use plain HTTP, and
  it is never stored or shown.
