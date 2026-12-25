# Everything in the full tenant export and import

Goal: one tenant is exported and all of its data is imported into another, new one from the screen.
The import itself is described in `docs/reference/amp/workspace-import.md`. This plan is about what the
AMP format carries. Each part adds a minor version of its own and can be released when it is merged.
Older packages stay readable, and what is not carried yet stays declared
(`packages/jobs/src/lib/migrations/uncarriedRecords.ts`).

| Part | Format | Areas (`uncarriedRecords.ts`) | Needs |
| --- | --- | --- | --- |
| 1, done | AMP 2.8 | `suppliers`, `stock`, `purchasing`, `sales_orders`, `materials`, `billing_layouts`, and the product catalog | |
| 2, done | AMP 2.9 | `contract_pricing` (11 tables), `usage_totals` (3), `discounts` (3), `special_tax_rules` (3), `external_tax` (1), `billing_access` (2) | Part 1: services that are products |
| 3 | AMP 2.10 | `contract_templates` (23) | Part 2: a template copies buckets, prepaid blocks and discounts |
| 4 | AMP 2.11, Enterprise | `marketplace_pricing` (12) | Part 2: unit pricing revisions |

`price_list_drafts` (`catalog_price_book_staged_prices`) stays behind and stays declared: the prices belong to a price
book import that is still open at the source, with its file, matches and reviewer.

The areas outside billing (`ACCEPTABLE_AREAS`) are a card of their own and come after these.

## Columns of carried records that are still left out

`ampWorkspaceBillingDetail.db.test.ts` pins this list.

| Column | Part |
| --- | --- |
| `client_contracts.template_contract_id` | 3 |
| `credit_tracking.refund_origin_leg_id`, `invoices.refund_origin_leg_id`, `transactions.refund_origin_leg_id` | never: state of the payment provider |

## How to add a part

1. `migration-spec`: the entities in `workspace.ts` with a table list of their own, the columns added to
   earlier tables in `compatibility.ts`, the new minor. Add both to `AMP_BILLING_TABLES` and
   `AMP_ADDITIVE_COLUMNS`, never to the list of an earlier minor.
2. `migration-sdk`: a row in the version gates of `validator.ts` and `builder.ts`.
3. `jobs`: the mapping, the matching rules for rows a new tenant can already hold, a decision per table in
   `tenantImportFreshness.ts`, totals beside `reconcileCommerce.ts`, and what a package of the previous
   minor may lack in `workspaceTransferPreflight.ts`.
4. Move the area from `BLOCKING_AREAS` to `RETIRED_AREAS`, so that older exports still read.
5. Labels in every locale, the dictionary, and a database suite that compares every row.

## Open for part 4

- Policies, bindings and quantity links point at marketplace connections, offers and subject mappings, which
  are made anew at the destination on purpose. Decide how a restored rule finds its connection. What cannot be
  bound stays declared with that reason.

## Found while building part 2

- Tables without a tenant column go through `ownRows` everywhere a loop reads or writes any mapped table. That
  includes the count in the export dialog (`tenantExportActions.ts`): when it fails, nobody can start an export.
- `adjustment_source_id`, `revision_id` and the authors of revisions name a record of one of several types, or a
  plain word, and nothing says which. `lookedUpLinks.ts` looks the type up at export; part 3 has the same authors.
- The database takes no contract block without its purchase or period, so that link cannot be deferred: the
  purchase's links to blocks are. For packages before 2.9 the import adds a finished purchase.
- A client's first billing profile has to be the default one after every record, not only at the end. An import
  stopped when another profile came first; default profiles are written first now.
- Deleting a contract line or a discount leaves `contract_line_discounts` behind, and a deleted portal user its
  billing profiles. Such rows are left out like the layout assignments of part 1.
- Deleting a contract, a contract line or a client's assignment leaves dated prices, their history, adjustments and
  usage behind. They are left out too, or a tenant that deleted a contract would read that money is missing. Two
  kinds stay declared: what an invoice was made from, and an adjustment or usage total that lost only its
  configuration, because billing finds those by their line. An adjustment without its assignment must not travel:
  with the link cleared, it would be billed to whichever client uses the line.
- Removing a line from a contract (`removeContractLine` in `contractLineRepository.ts`) keeps its services and
  configurations. They travel since 2.7 and are still named as missing then, with the usage prices of such a
  configuration. Not changed here.
- `billing_profile_contacts` and `client_portal_user_billing_profiles` have no matching rule. Clients, contacts and
  billing profiles of a package are always created new, so none of their rows, nor their one manager, can be there before.
- Only the bucket period that is running is recalculated, every night. An entry that changes adds or takes away its own
  minutes, so a past period that was off at the source stays off.
- `csvTaxImportService` writes `external_tax_imports` without an invoice, which the column refuses. Not fixed here.

## Found while building part 1

- A chosen layout can be a built-in one. Its id differs per installation, so it travels by code.
- A stock count writes its movements as `manual` with the count as their source, so `manual` has a reference too.
- Loans (`loan`) point at check-outs like `checkout` does, and `rma_cases.custody_id` at the custody record of
  an asset. All three wait for the asset card and are declared as details.
- Deleting a material, a document or a quote layout leaves its id behind in other rows. Such an id points at
  nothing and is dropped by the exporter with a log line, not declared as missing money.
- Deleting a client leaves its layout assignments behind too. There the client is the scope of the row and
  the database refuses a scope without one, so the exporter leaves out the whole row.
