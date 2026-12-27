## HaloPSA as a migration source

Ticket #alga-2026-0003560. An MSP that leaves HaloPSA can now bring its account
into AlgaPSA from **Settings → Migrations**: connect with an API application,
review the counts, and copy in the background. The files of an earlier pull can
also be uploaded, and `alga-migrate pull halopsa-rest <dir>` writes them.

**This has not been tested with a real HaloPSA account.** It follows the API
documentation and OpenAPI file Halo publishes. The mapping stays unverified
until a customer supplies a pulled directory.

## Leaving record types out

HaloPSA uses the record type picker from #4877, like ConnectWise and MSP Manager:

- [x] **Price protection on downloads.** `sourceContainsPrices` in
      `server/src/lib/migrations/migrationPriceAccess.ts`: HaloPSA `Items.csv`,
      `ItemSuppliers.csv`, `Contracts.csv`, their parts and any unrecognized
      HaloPSA file need `billing:read` to list or download, and so does every
      file of a source type this build does not know.
- [x] The HaloPSA record types and the file-to-type map. An action is both a
      comment and its time, so comments can only be left out together with time.
      Time can be left out on its own.
- [x] Excluded files are skipped in the puller, the connector and the file check.
      Nothing is requested from HaloPSA for an excluded type, not even a count.
- [x] `MigrationStager`: excluding products also excludes prices and supplier
      offers.
- [x] `csv/engine.ts`: the HaloPSA id columns in `EXPORT_REFERENCE_COLUMNS`.
- [x] The HaloPSA upload form offers the picker. What the selection already says
      is no longer repeated in the omissions text, in every locale.

If HaloPSA refuses tickets, actions or assets, the review still opens and names
them, so they can be left out. Left selected, the pull fails.

## What it imports

Clients, sites, users as contacts, tickets, actions as comments and ticket time,
assets, items with costs and prices, supplier offers, and contracts as inactive
drafts. File names and sizes of attachments are listed as excluded.

- An action that does not say whether the customer can see it imports as internal.
- An id that names a record missing from the files is cleared and reported. Before,
  one such id would have rejected the whole package.
- Asset statuses are mapped in **Configure**. An inactive asset is matched to an
  archived status, normally Retired.
- **Inactive clients, sites and contacts import as active**, because AMP has no
  status column for them. The flag is kept as source data, and the report gives
  their number per file.
- Item prices are not applied. They wait for review in Price Books.
- A later import with the same source account key adds only what is new.

Other integrations, such as a Salesbuildr match, find the Alga record for a Halo
id in `migration_identity_mappings` by `source_record_id`. The package also
carries the ids in `external_identifiers`, but the import does not store that
table. There is no Salesbuildr code on `main` today.

## What it leaves out

Opportunities, quotes, sales and purchase orders, stock levels, contract lines,
recurring invoices, invoices, knowledge base articles, projects, appointments,
attachment contents, password fields, notes on clients, sites, users and assets,
inactive items, and agents and teams as records.

- Would need new AMP tables: opportunities, quotes, sales and purchase orders,
  recurring invoices, invoices and contract lines.
- Would need no new table: stock levels. `stock_locations` and `product_stock`
  exist.

Opportunities and stock levels are the likeliest follow-ups.

## Changes to shared code

- The conversion engine can write external identifiers and report a source row
  number. Both are off unless a connector asks, so the other sources produce the
  same packages.
- `EXPORT_REFERENCE_COLUMNS` gained `contract_id`, `item_id`, `action_id` and
  `attachment_id`. For any source, an unmapped column with one of those names is
  now dropped with a warning when the type it points to is excluded.
- A supplier offer from an external PSA import needs `vendor:update`, and
  `vendor:create` for a new vendor. Spreadsheet vendor lists are unchanged.
- There is no migration and no new application SQL.

## Tests

- Connector: conformance and row counts, each mapping, references across files,
  missing optional files, malformed rows.
- Puller, against a fake account: paging, short lists and histories, token
  renewal, rate limits, GET only, resume, `since`, team exclusion, secrets. With
  types excluded, the request log shows no call to their endpoints.
- Server and browser: upload, missing files, excluded files, copy in every
  locale, price files listed and downloaded only with `billing:read`.
- Real database: pulled parts through prepare, plan and apply, repeat import,
  later import, work dates across midnight, missing permissions, and the same
  exclusions twice without duplicates, and an inactive asset. The test is in the
  Citus runtime list. It passes on Postgres and on Citus 12.1.
- By hand in the app, against a mock HaloPSA server with invented data: assets
  and contracts excluded, shown as left out in the review, never requested, and
  the import completed without them.

## HaloPSA facts its documentation does not confirm

1. The page size limit for anything except Tickets, and that order=id gives a stable order.
2. Whether a ticket list row includes details, user_id, team_id, last_update and attachment_count.
3. Whether /Tickets includes closed tickets by default, and whether domain=reqs leaves projects out.
4. How to select tickets by update date in the request.
5. The largest count /Actions accepts, its default, and whether record_count is the full total.
6. Any way to read actions in bulk without a ticket id.
7. The time zone of returned dates. Values without an offset are read as UTC.
8. The unit of timetaken. Hours are assumed.
9. The meaning of who_type, and how to tell an agent from a user in every case.
10. Whether hiddenfromuser covers every kind of private note.
11. The values of billingperiod and billing_period_string.
12. The response shape of /Item, /Agent, /Status, /Priority, /TicketType and /Team.
13. Whether item detail returns item_suppliers.
14. The currency of item, supplier and contract amounts. Without one, the Alga tenant currency is assumed and recorded.
15. Which field holds the product SKU. No SKU is mapped.
16. How /FieldInfo ties a custom field to clients, tickets or assets, and which fields can hold secrets.
17. Which permissions an API application needs beyond the scope "all".
18. Whether a 429 response includes Retry-After.
19. Whether inactive items and expired contracts can be listed. Only active items are requested.
20. Whether site.client_id, typed as a decimal, always matches the integer client id.
21. Whether an action id is unique across tickets. It is combined with the ticket id.
22. What each delivery address line holds. Line 3 is read as the city, 4 as the region and 5 as the postal code.
23. How an empty date is returned. A date before 1902 is read as empty.
24. Which asset key field holds the serial number. It is found by the field name.
