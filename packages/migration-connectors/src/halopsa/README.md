# halopsa-rest

Converts the CSV files the HaloPSA puller writes into one AMP package.

The source is the HaloPSA REST API. Field names come from the
[OpenAPI file](https://haloacademy.halopsa.com/api/swagger/v2/swagger.json) and
the [API documentation](https://haloacademy.halopsa.com/apidoc/) that Halo
publishes, both read on 2026-12-17.

**This has not been run against a HaloPSA account.** The fixtures are built from
the documented shapes. [What the documentation leaves open](#what-the-documentation-leaves-open)
lists every assumption. A pulled directory from a real account is needed to
settle them.

The connector never touches the network. The puller in
`packages/migration-sources/src/halopsa` downloads the files, either from
**Settings → Migrations** or with `alga-migrate pull halopsa-rest <out-dir>`.

## Browser import

In **Settings → Migrations**, choose **HaloPSA**.

- **Connect** asks for the API details from **Config → Integrations → Halo API**
  in HaloPSA, shows what the account holds, and copies it in the background.
- **Upload files** takes the files of an earlier pull. Select them together.

Keep the same **Source account key** for every import from one HaloPSA account.
Records that were imported before are skipped, not updated.

Record types can be left out on either path. An excluded type is not requested
from HaloPSA, its files are not needed, and they are ignored when present.

- Excluding products also leaves out prices and supplier offers.
- An action is both the comment and its time. Time can be left out on its own.
  Comments can be left out only together with time.
- Clients, sites and users are always required, and so is `Agents.csv`.
- A field that carries the id of an excluded asset, contract or item is dropped
  with a warning.

## Files

Each file has the columns listed here, and no others: the puller writes an
allowlist. Columns described as kept have no AMP column. They travel as
`custom_field_values`, or in `extension_json` for clients and contracts.
`custom_fields` holds a JSON object of label and value, and each entry becomes a
custom field value under its own label.

### Clients.csv → organizations

| Column | AMP column |
| --- | --- |
| `id` | `source_record_id` |
| `name` | `name` |
| `website` | `website` |
| `ref`, `toplevel_name`, `inactive` | kept in `extension_json` |
| `custom_fields` | kept |

### Sites.csv → locations

| Column | AMP column |
| --- | --- |
| `id` | `source_record_id` |
| `client_id` | `organization_package_record_id` |
| `name` | `name` |
| `delivery_address_line1` / `delivery_address_line2` | `address_line1` / `address_line2` |
| `delivery_address_line3` | `city` |
| `delivery_address_line4` | `region` |
| `delivery_address_line5` | `postal_code` |
| `country_code_alpha2` | `country_code` |
| `phonenumber` | `phone` |
| `ref`, `timezone`, `inactive`, `custom_fields` | kept |

### Users.csv → contacts

Halo calls a client's contacts users.

| Column | AMP column |
| --- | --- |
| `id` | `source_record_id` |
| `client_id`, else the client of the site | `organization_package_record_id` |
| `site_id` | `location_package_record_id` |
| `firstname` / `surname`, else `name` split in two | `first_name` / `last_name` |
| `emailaddress` | `email` |
| `title` | `title` |
| `phonenumber`, else `mobilenumber` | `phone` |
| `email2`, `email3`, `mobilenumber`, `inactive`, `custom_fields` | kept |

A user without an email address is skipped with a diagnostic, because an Alga
contact needs one. This includes the "General User" of each site.

**Inactive clients, sites and users import as active.** AMP has no status column
for them. The `inactive` flag is kept, and one `HALO_INACTIVE_AS_ACTIVE`
diagnostic per file gives the number of records.

### Agents.csv (lookup only)

`id`, `name`, `firstname`, `surname`, `email` and `isdisabled` name the author of
an action and the technician of a time entry. No Alga user is created.

### Tickets.csv → tickets

| Column | AMP column |
| --- | --- |
| `id` | `source_record_id` and `source_ticket_number` |
| `client_id` | `organization_package_record_id` |
| `site_id` | `location_package_record_id` |
| `user_id` | `requester_package_record_id` |
| `summary` | `title` |
| `details` | `description` |
| `status_name` | `status_name` |
| `priority_name` | `priority_name` |
| `category_1` to `category_4` (`category_2`, `category_3`) | `category_name`, joined with ` / ` |
| `dateoccurred` | `created_at` |
| `last_update` | `updated_at` |
| `dateclosed` | `closed_at` |
| `user_name`, `tickettype_name`, `team`, `agent_name`, `custom_fields` | kept |

Halo defines priorities per SLA, so the puller looks a priority name up by SLA
and priority together.

### Actions.csv → ticket_comments and time_entries

| Column | AMP column |
| --- | --- |
| `ticket_id` and `id`, joined with a hyphen | `source_record_id` |
| `ticket_id` | `ticket_package_record_id` |
| `note`, else `outcome` | `body` |
| `hiddenfromuser` | `is_internal` |
| `datetime` | `created_at` |
| `actionby_user_id`, when it is a pulled user | `author_package_record_id`, with the user's name and client |
| `actionby_agent_id`, else `who_agentid`, else `who` | `author_name` |

An action that does not say whether the customer can see it imports as
**internal**, with a `HALO_VISIBILITY_UNKNOWN` diagnostic. The puller leaves
system actions out.

An action with time taken also becomes a time entry.

| Column | AMP column |
| --- | --- |
| `timetaken` (hours) | `duration_minutes` |
| `actionarrivaldate` / `actioncompletiondate`, when they span the time taken | `starts_at` / `ends_at` |
| otherwise `datetime` | `starts_at`, and the duration gives `ends_at` |
| `actisbillable` | `billable` |
| the agent's id, email and name | `technician_external_identifier`, `technician_email`, `technician_name` |

Map technicians to active MSP users in **Configure**. Time of unmapped
technicians is skipped. Imported time is nonbillable history, and its work date
is the technician's local day.

### Attachments.csv (optional) → exclusions

`ticket_id`, `id`, `filename` and `filesize` list the files that stay in HaloPSA.
Each becomes an `attachment_unreadable` exclusion. Transfer files separately.

### Assets.csv → assets

| Column | AMP column |
| --- | --- |
| `id` | `source_record_id` |
| `client_id` / `site_id` | `organization_package_record_id` / `location_package_record_id` |
| `key_field`, else `inventory_number` | `name` |
| `inventory_number` | `asset_tag` |
| `assettype_name` | `asset_type_name` |
| the key field whose name contains "serial" | `serial_number` |
| the key field whose name contains "model" | `model` |
| `manufacturer_name` | `manufacturer` |
| `supplier_purchasedate` | `purchase_date` |
| `warranty_end` | `warranty_ends_on` |
| `status_name` and `inactive` | `status`, and `status_kind` in `extension_json` |
| `status_name`, `username`, `inactive`, `custom_fields` | kept |

The key fields are `key_field`, `key_field2` and `key_field3`, named by
`key_field_name`, `key_field2_name` and `key_field3_name`. Each is also kept
under its name.

Map the statuses in **Configure**. An inactive asset gets a status of its own,
such as `Active (inactive)`, or `Inactive` when Halo names none. Its kind is
`archived`, so it is matched to the first archived status, normally **Retired**,
unless you choose another. An active asset without a status name imports as active.

### Items.csv (optional) → products and catalog_prices

| Column | AMP column |
| --- | --- |
| `id` | `source_record_id` |
| `name` / `description` | `name` / `description` |
| `assetgroup_name` | `category_name` |
| `goodsoutunit` | `unit_of_measure` |
| `costprice`, or `recurringcost` when `isrecurringitem` | `cost_minor` |
| `purchase_currency_code_name` | `cost_currency` |
| `baseprice`, or `recurringprice` when `isrecurringitem` | `catalog_prices.rate_minor` |
| `sales_currency_code_name` | `catalog_prices.currency` |
| `manufacturer_name`, `supplier_part_code` | kept |

Prices are not applied. Download them in **Preflight** and review them in Price
Books.

### ItemSuppliers.csv (optional) → vendor_products

| Column | AMP column |
| --- | --- |
| `id` | `source_record_id` |
| `item_id` | `product_package_record_id` |
| `supplier_name` | `vendor_name` |
| `supplier_sku` | `vendor_sku` |
| `cost` | `unit_cost_minor` |
| `currency_name` | `cost_currency` |
| `is_default` | `is_preferred` |

Importing supplier offers needs `vendor:update`, and `vendor:create` for a vendor
that is not in Alga yet.

### Contracts.csv (optional) → contracts

| Column | AMP column |
| --- | --- |
| `id` | `source_record_id` |
| `client_id` | `organization_package_record_id` |
| `ref`, else `refextra` | `name` |
| `note` | `description` |
| `contract_status` | `status` |
| `start_date` / `end_date` | `starts_on` / `ends_on` |
| `billing_period_string` | `billing_frequency` |
| `contracttype_name`, `billingperiod`, `periodchargeamount` | kept in `extension_json` |
| `custom_fields` | kept |

Contracts import as inactive drafts without lines. Weekly, monthly, quarterly
and yearly periods set the billing frequency. Others become monthly, with a
warning.

## HaloPSA ids after the import

Every record keeps its Halo id as `source_record_id`. On import, Alga stores it
in `migration_identity_mappings` as `source_record_id`, with the Alga record it
became and the source account namespace. **That table is where another
integration finds the Alga record for a Halo id.**

The package also carries the ids of organizations, locations, contacts, assets
and products in `external_identifiers`. That table stays in the package. The
import does not store it.

## Value conventions

- A date and time without an offset is read as UTC. A calendar date keeps the
  day as written.
- Rich text becomes plain text, with one `HALO_RICH_TEXT_FLATTENED` diagnostic
  per file.
- An id that names a record missing from the files is cleared with a
  `HALO_REFERENCE_MISSING` diagnostic. A row that cannot exist without it is
  skipped.
- An unusable date is left empty, with `HALO_INVALID_DATE`. This includes a
  contract end date before its start.
- The package namespace is `halopsa:<namespace>`.

## What the documentation leaves open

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

The same list is in `feeds.ts` as `HALOPSA_UNCONFIRMED`.
