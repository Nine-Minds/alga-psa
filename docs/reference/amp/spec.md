# AMP format v2.20.0

## Container

An AMP package is a ZIP archive with `data.sqlite` and zero or more binary
entries at `attachments/<first-two-lowercase-hex>/<lowercase-sha256>`. Entry
paths are derived only from validated digests. ZIP names are unique, UTF-8,
case-sensitive and use `/`. Directories, links, encryption, traversal,
duplicate names and unlisted entries are invalid. Consumers open `data.sqlite`
read-only with SQLite extensions disabled and use parameterized SELECTs over
the tables below.

Limits count expanded bytes, not compression savings: 100 MiB per attachment,
1 GiB for all expanded entries, and 50,000 ZIP entries including
`data.sqlite`. The compressed archive is also limited to 1 GiB. Consumers
check declared sizes, enforce a running expanded-byte total, and verify actual
sizes and digests before writing content to disk.

## Tables

The package contains `amp_manifest`, the core entities `organizations`, `locations`,
`contacts`, `tickets`, `ticket_comments`, `assets`, `contracts`, `time_entries`, `products`, `services`, `catalog_prices`,
`vendor_products`, and the workspace entities enumerated in the
[data dictionary](data-dictionary.md#workspace-entities-amp-2).
Workspace entities cover people and authorization assignments, work catalogs, projects/tasks,
conversations, operational time, calendars/business hours, meetings and appointment requests,
documents/KB and authored workflow configuration/history. Auxiliary tables are
`external_identifiers`, `custom_field_values`, `package_diagnostics`, `attachments`, `exclusions`, and,
from 2.14, `protected_files`.
Exact columns and row schemas are published by `@alga-psa/migration-spec`. Any other table,
trigger, view, or unexpected column is invalid. A producer does not select native columns implicitly.

## Manifest

`amp_manifest` has exactly one row. Required values include format version
(`2.20.0` for a package in which a contract assignment has an end date or an arrears hold cutoff, else
`2.19.0` for a package in which a time sheet holds the audit of a reversal, else `2.18.0` for a package in which a quote decision holds signed content, else `2.17.0` for one in which a quote
line's description was edited for its quote, else `2.16.0` for one in which a record holds a tax provider setting, else `2.15.0` for one in which a
document or folder names its `audience`, else `2.14.0` for one with `protected_files` rows, otherwise `2.13.0`), package id, UTC creation time, producer name/version, source system,
`content_sha256`, and `attachments_sha256`. Content hashes entity rows, identifiers, custom fields, attachment ownership metadata and exclusions using
the canonical ordering rules below. The attachment hash is SHA-256 of UTF-8
lines for unique content digests sorted by byte order, each line exactly
`<lowercase-sha256>\t<expanded-size>\n`.

## Values and relationships

Identifiers are opaque strings up to 256 UTF-8 bytes and are never Alga
database ids. Timestamps are RFC 3339 UTC with trailing `Z`; dates are
`YYYY-MM-DD`; money uses integer minor units and ISO 4217 currency codes;
text is UTF-8 and at most 64 KiB; `extension_json` is at most 16 KiB and depth
8. Authored content — a ticket description, a comment or document body, an
editor's block JSON, a workflow definition graph — is bounded instead by the
content limit of 4 MiB and, for JSON, depth 64: tenant content is not extension
metadata, and a producer that cannot fit one field within it declares the field
as an exclusion rather than refusing the package. Boolean values are SQLite integers `0` or `1`.

References use `package_record_id` and are validated by consumers. Required
v1 core edges remain required: locations to organizations and comments to
tickets. Optional references may be null where the schema allows it.

## Attachments and exclusions

Each `attachments` row associates one entity with a digest, byte size, media
type, and optional source filename. Repeated ownership references may share a
digest, but the ZIP contains one entry per unique digest. The entry content
must match both the declared size and SHA-256.

`exclusions` is independent of `package_diagnostics`. Its reason is one of
`msp_private`, `commercial`, `secret`, `deferred`, or `attachment_unreadable`, with a
non-empty explanation and optional owner reference. Producers exclude the
credential vault with reason `secret`. Plaintext credentials and connection
secrets are never serialized. `package_diagnostics` remains producer warning
or informational output and is not a declared exclusion.

## Protected files

A `protected_files` row is a file whose access rule the package cannot carry: a published file of a
named ticket conversation. Its bytes are stored and indexed like attachment bytes, but it has no
owner record. A consumer makes nothing reachable from it unless it can prove the conversation and its
audience at the destination, which AMP does not carry. Holding the file back, and naming it in the
import report, is the expected outcome.

Record ids are `protected-file:<file_id>`. The prefix `protected-file:` is reserved: a validator
refuses it in the ids of `attachments`, `files` and `documents`, and refuses a protected file id that
also appears there as an ordinary record. A validator cannot detect a package that removes the
protected row and renames the record: it then describes an ordinary file.

## Canonical content hash

`content_sha256` is SHA-256 over entity tables, `external_identifiers`, `custom_field_values`, `attachments`, `exclusions` and `protected_files`
(the manifest and producer diagnostics are excluded): sort table names, sort rows by `package_record_id`,
serialize each row as JSON with sorted keys and nulls omitted, prefix with
`<table>:`, join rows with LF, then hash the UTF-8 bytes.

## Export delivery

A producer that serves a package over HTTP writes it to private temporary storage, streams it from disk with a
`Content-Length`, and deletes it when the download ends, is cancelled or is aborted; a package that is never
pulled is removed by the 24-hour temporary-directory sweep. The workspace export is not persisted in object
storage. The Alga web app's framework may deliver the stream with chunked transfer instead of the length
(see `security.md`).

## Compatibility and validation

This implementation accepts AMP `2.0.x` through `2.20.x`. AMP 1 SQLite-only files
are not AMP 2 ZIP packages and are rejected; there is no compatibility
conversion path.

AMP 2.3 adds two optional core tables. Each `contracts` row requires an
organization and each `time_entries` row requires a ticket. Producers that
include these tables, even empty, must declare at least version `2.3.0`.

AMP 2.7 adds the billing domain of a tenant export. These tables, even empty,
must declare at least version `2.7.0`. Minors 2.4 to 2.6 were never published.

AMP 2.8 adds vendors, stock, purchase and sales orders, vendor bills, materials
and document layouts. These tables, even empty, must declare at least version
`2.8.0` (`AMP_28_REQUIRED`). A writer that declares an older version leaves out
the tables and columns of 2.8 and refuses a value it would have to drop.

AMP 2.9 adds contract buckets, prepaid block terms and purchases, dated unit
quantities and prices, usage totals, discounts, special tax rules, imported
external tax and access to billing profiles. The same rules apply with version
`2.9.0` (`AMP_29_REQUIRED`).

AMP 2.10 adds the details of tickets, clients, contacts, projects, assets, boards and
other records that earlier minors named as not carried, and tags and custom fields. The
same rules apply with version `2.10.0` (`AMP_210_REQUIRED`). Minors are numbers, not
decimals: 2.10 comes after 2.9.

AMP 2.11 adds contract templates with everything a contract made from one gets, and contract
line presets. The same rules apply with version `2.11.0` (`AMP_211_REQUIRED`).

AMP 2.12 adds the pricing rules of the Enterprise marketplace with their history. The same rules
apply with version `2.12.0` (`AMP_212_REQUIRED`). An installation may not have these record types.
A reader accepts the package all the same, restores the rest and reports the records it left out.

AMP 2.13 adds the audit log of recorded changes as `audit_entries`. The same rules apply with version
`2.13.0` (`AMP_213_REQUIRED`).

AMP 2.14 adds `protected_files` (`AMP_214_REQUIRED`). Only a package that holds such a row declares
`2.14.0`. Every other package stays `2.13.0`, so destinations that predate 2.14 keep importing it
and refuse only the packages whose files they would not know to protect.

AMP 2.15 adds the optional column `audience` to `documents` and `document_folders`: `requester`, `shared_it`
or `organization_private`. Any other value is `AMP_INVALID_VALUE`. A producer writes it only where `client_visible`
does not say who may read the record, so only for `shared_it`, and only such a package declares `2.15.0`.
An older destination refuses that package and keeps importing every other one. Without an audience, a
reader takes `client_visible`: `requester` when it is set, otherwise `organization_private`. When the two
contradict each other, the narrower one holds.

AMP 2.16 adds the tax provider settings as optional columns: `workspaces.default_tax_provider` and
`default_provider_tax_code`, `client_tax_settings.tax_provider`, `invoices.tax_provider` and
`services.provider_tax_code`. Only a package in which one of them holds a value declares `2.16.0`; every
other package is written without them. An older destination refuses a package that declares it, because
dropping the provider would bill with internal tax. `client_tax_settings.tax_provider` distinguishes an
absent value, which inherits the workspace default, from `none`. The values are not checked against a list
of providers. Credentials are never exported, and neither are the provider's documents, queued operations
and line results. So an imported invoice can name a `tax_provider` without any document record for it.

AMP 2.17 adds the optional column `quote_items.catalog_description_edited`: the line's description was edited
for its quote and differs from the product's text. A package in which a quote line has it set declares at least
`2.17.0`; a package declaring a lower version is written without the column. An older destination refuses such a package,
because it would show the line with the product's text again. A package without the column restores every
line as not edited.

AMP 2.18 adds to `quote_decisions` the signed content of a quote decision: `snapshot_id`, `snapshot_version`,
`snapshot_content`, `snapshot_hash` and `snapshot_standard_layout_code`. It adds no table. Only a package in which one of these
columns holds a value declares at least `2.18.0`, whatever lower minors its other data needs. A writer that declares an
older version leaves these columns out and refuses a value it would have to drop. See
[Signed quote content](#signed-quote-content-amp-218).

AMP 2.19 adds to `time_sheets` the audit of a reversed approval: `reversal_reason`, `reversed_at` and
`reversed_by_package_record_id`. It adds no table. Only a package in which one of these columns holds a value declares
`2.19.0`, whatever lower minors its other data needs. A writer that declares an older version leaves these columns out
and refuses a value it would have to drop.

AMP 2.20 adds the optional column `client_contracts.arrears_hold_through`, a date. An assignment that had ended
when its installation began billing final arrears periods has the day of that upgrade here, and the periods it
owed by then are billed only if a person releases them. A package declares `2.20.0` when any assignment has a
cutoff **or an end date** (`ends_on`), so a destination older than that refuses such a package. The end date
counts because it tells the two producers apart: in a 2.20 package an end date without a cutoff means the
assignment bills as usual, while in an older package it says nothing about what was already owed. An importer of
an older package therefore gives every restored assignment that has ended by the day of the import that day as its
cutoff, and holds the restored periods that fall under it. A package without ended assignments keeps the version
its other data needs.

A minor version can add optional tables or columns while preserving the
meaning of existing fields. A column a later minor added (`AMP_ADDITIVE_COLUMNS`) is
legitimately absent from a package an older producer wrote, so the exact
column-set check treats it as optional and readers select only the columns the
file actually has. The content hash omits null and absent keys, so adding such
a column never changes the digest of a package that does not carry it.

Added in 2.1: `tickets.source_ticket_number`, the source system's own human
ticket number. A consumer records it as the imported ticket's origin identity.
Alga's own `ticket_number` stays under model control, except in a whole-tenant
transfer between Alga installations: there the ticket is the same one and keeps
its number.
The existing-tenant importer scopes this identity by source system and the
record's external identifier namespace (source account), stored together in
`external_parent_id`. Equal numbers from unrelated sources do not collide.
Version 2.2 introduced catalog additions.
Do not relabel a package to bypass a version refusal: upgrade the destination.
Exports leave the charge-level contract, parent and service-period fields
empty and use `invoice_charge_details` instead.

Added in 2.7: the billing entities (`billing_contracts`, `client_contracts`,
`contract_lines`, `contract_line_services`, `contract_line_service_configs`,
`invoices`, `invoice_charges`, `invoice_charge_details`, `quotes`, `quote_items`) with their supporting
catalogs (`tax_regions`, `tax_rates`, `tax_rate_components`, `service_prices`),
and the billing columns of `time_records`. Money is an integer amount in the
currency's minor units, never a decimal: a `money` column is accompanied by a
`currency` column on the same entity, or inherits one through a required
reference (an invoice charge is in its invoice's currency). The import engine
reports these entities as carried, not applied for partial imports.
`billing_contracts` holds the native contracts of a tenant export. It is
separate from the core `contracts` table, whose rows import as inactive drafts.
The [installation transfer](workspace-import.md#transfer-an-alga-tenant-with-billing) requires AMP 2.7 or later and restores billing through the migration worker.

It also adds `billing_profiles`, `invoice_payments`, `financial_transactions`,
`credits`, `credit_allocations` and `invoice_time_links`. Older packages omit
all of these tables. That is format compatibility, not evidence of zero
payments/credits or of complete financial coverage. An older reader must reject
2.7 and direct the operator to upgrade; never relabel the package.
Native financial values must be exact, safe integer minor units. Fractional
legacy values and integers outside ±9007199254740991 fail export instead of
being rounded. Provider metadata and execution state are not transported.

The remaining 2.7 additions are contract and pricing details, invoice and quote
links, time billing state, restricted credit provenance, client tax settings
and rates, usage and invoice links, recurring periods, principal classification
and project deposit scope. See the [dictionary](data-dictionary.md#contract-pricing-and-link-fields).
Prepaid hour blocks, contract price schedules, project billing, fixed-fee ticket
services and invoice details, payment terms, units of measure, quote decisions and
activity are [entities of their own](data-dictionary.md#prepaid-hours-project-billing-and-document-detail).
AMP 2.7 also carries price-book ownership of catalog rates and
item availability (`price_books`), the client billing cadence invoices are
linked to (`client_billing_cycles`) with the per-client billing policy and cycle
anchor those windows are counted from (`client_billing_settings`),
payment-reversal identity
(`invoice_payments.reversed_payment_package_record_id`), tenant tax policy and
number sequences in `workspaces.extension_json`, client billing contact and
location billing details in owner extensions, and the ad-hoc and interaction
work-item kinds of billable time. A 2.3 or older package stays readable for a
partial import but is refused for a full transfer, because restoring from one
would publish unowned rates, re-bill settled periods, re-anchor a client's
cadence, reissue a number a restored invoice already carries and offer a
reversed payment for reversal again. See the [dictionary](data-dictionary.md#price-book-cadence-and-work-item-fields).

Added in 2.8: `suppliers`, `supplier_items`, `inventory_locations`,
`inventory_settings`, `kit_components`, `inventory_levels`, `inventory_units`,
`inventory_movements`, `inventory_transfers`, `inventory_transfer_lines`,
`inventory_counts`, `inventory_count_lines`, `returns`, `return_events`,
`staging_lines`, `staging_containers`, `staging_container_items`,
`purchase_orders`, `purchase_order_lines`, `purchase_order_costs`,
`supplier_bills`, `supplier_bill_lines`, `sales_orders`, `sales_order_lines`,
`ticket_materials`, `project_materials`, `invoice_layouts`,
`invoice_layout_assignments`, `invoice_layout_sections`, `invoice_layout_blocks`,
`invoice_layout_rules`, `quote_layouts` and `quote_layout_assignments`, and the
fields of `services` that make a record a product. They are written by the
tenant-owner export only. See the
[dictionary](data-dictionary.md#vendors-stock-orders-materials-and-layouts-amp-28).

Added in 2.9: `contract_buckets`, `contract_bucket_services`, `prepaid_block_terms`,
`prepaid_block_issuances`, `contract_service_defaults`, `unit_pricing_revisions`,
`assignment_unit_pricing_revisions`, `unit_pricing_revision_history`,
`unit_adjustments`, `unit_adjustment_segments`, `service_rate_tiers`,
`usage_period_totals`, `usage_measurement_revisions`, `bucket_usage`, `discounts`,
`contract_line_discounts`, `contract_discount_assignments`, `tax_holidays`,
`tax_thresholds`, `tax_composites`, `external_tax_imports`,
`billing_profile_contacts` and `portal_billing_profile_access`, and fields of
`invoices`, `invoice_charges`, `invoice_charge_details` and `hour_blocks`. They are
written by the tenant-owner export only. See the
[dictionary](data-dictionary.md#buckets-prepaid-blocks-usage-discounts-and-special-tax-amp-29).

Added in 2.10: `tags`, `tag_links`, `tag_display_rules`, `tag_references`,
`invoice_custom_fields` and `attribute_definitions`, and fields of the core entities and
of workspace entities. They are written by the tenant-owner export only, so the content of
a co-managed export did not change. See the
[dictionary](data-dictionary.md#record-details-tags-and-custom-fields-amp-210).

Added in 2.11: `contract_templates`, `contract_template_lines`, `contract_template_line_terms`,
`contract_template_line_services`, `contract_template_service_configs`,
`contract_template_service_fixed_configs`, `contract_template_service_hourly_configs`,
`contract_template_service_usage_configs`, `contract_template_service_bucket_configs`,
`contract_template_line_fixed_configs`, `contract_template_buckets`,
`contract_template_bucket_services`, `contract_template_prepaid_blocks`,
`contract_template_service_defaults`, `contract_template_legacy_services`,
`contract_template_price_schedules`, `contract_template_price_sets`, `contract_template_prices`,
`contract_template_discount_copies`, `contract_line_presets`, `contract_line_preset_services`,
`contract_line_preset_fixed_configs` and `contract_line_preset_prepaid_blocks`, and the template
of a `client_contracts` row. They are written by the tenant-owner export only. See the
[dictionary](data-dictionary.md#contract-templates-and-line-presets-amp-211).

Added in 2.12: `marketplace_supplier_offers`, `marketplace_offer_costs`,
`marketplace_pricing_policies`, `marketplace_pricing_policy_versions`,
`marketplace_pricing_assignments`, `marketplace_pricing_decisions`,
`marketplace_pricing_publications`, `marketplace_quantity_links`,
`marketplace_pricing_review_issues`, `marketplace_reconciliation_issues`,
`marketplace_reconciliation_issue_events`, `marketplace_invoice_evidence`,
`marketplace_invoice_evidence_segments` and `marketplace_renewal_rules`. They are written by the
tenant-owner export of an Enterprise workspace only. See the
[dictionary](data-dictionary.md#marketplace-pricing-amp-212).

Added in 2.13: `audit_entries`, written by the tenant-owner export only. An entry can be about a record or a
person that no longer exists, so it carries their original ids as text beside the references.
`record_package_record_id` is set only when that record is in the package, and then resolves in the table
`record_entity` names (`AMP_INVALID_REFERENCE` otherwise). No other record may point at an audit entry. See the
[dictionary](data-dictionary.md#audit-log-amp-213).

A 2.7 to 2.13 package is still a complete transfer: it is checked against the tables and
columns of its own minor, and what it left out is in its exclusions.

A contract service inherits its currency through the line's contract.
A standalone line template may have no currency.
Full transfer requires the complete tenant-owner schema and files, an eligible
destination and server-owned admission. The reader checks both the version
and the actual schema. Older readers can reject unknown columns before
reporting an unsupported version. Upgrade the reader and retain the original file.

Validation errors use stable codes from `AMP_ERROR_CODES`, including
`AMP_UNSUPPORTED_VERSION`, `AMP_INVALID_PACKAGE_STRUCTURE`, `AMP_LIMIT_EXCEEDED`, `AMP_INVALID_VALUE`,
`AMP_INVALID_REFERENCE`, and `AMP_HASH_MISMATCH`.

## Signed quote content (AMP 2.18)

`snapshot_content` is the content a client was shown when deciding a quote, and `snapshot_hash` is the lowercase hex
SHA-256 of its canonical JSON. `snapshot_id`, `snapshot_version` (1), `snapshot_content` and `snapshot_hash` are either
all present or all absent. The package holds the content and hash as made at signing, so the content names records and
files by the ids of the source.

The exporter and the importer verify version, content and hash. A package with a partial or unverifiable set is refused
before a workspace exists (`TRANSFER_SNAPSHOT_INVALID`). The importer then rewrites the ids at the paths below to the
ids of the destination and computes the hash again. **The restored hash therefore differs from the one made at
signing.** The package keeps the original pair.

| Rewritten path | Names |
| --- | --- |
| `pdf.viewModel.quote_id`, `.client_id`, `.contact_id` | The quote, client and contact |
| `quote_item_id`, `applies_to_item_id`, `service_id`, `applies_to_service_id`, `location_id`, `location.id` in every collection of lines under `pdf.viewModel` | Lines, services and locations |
| `location_id`, `location.id` of `pdf.viewModel.groups_by_location` | Locations |
| `pdf.viewModel` `client.logo_url`, `contact.logo_url`, `tenant.logo_url` | Files and documents |
| Links in `pdf.viewModel.terms_and_conditions_block`, `.terms_and_conditions_rich` and `view.quote.terms_and_conditions_block` | Files and documents |
| Literal image sources in `pdf.templateAst` | Files and documents |
| `pdf.templateId` | The layout. A built-in layout has another id in each installation and is named by `snapshot_standard_layout_code` |

Everything else stays as signed. The id of a record or file that no longer existed at the source also stays, since no
reader can resolve it on either side. A record that still exists but is not in the package blocks the export, as does
content that is damaged or over the content limit; in that case all four fields are left out, never some of them.

## Graph and import semantics

References are create-only identities. Self-referencing folders and message replies must be acyclic;
consumers order them before applying children. A package may not use native IDs to bypass these edges.
The semantic field catalog and fixture in the conformance suite include every workspace entity.

A co-managed producer reads records and file metadata in one repeatable-read database transaction.
Native storage keys are immutable object identities: a replacement upload allocates a new key.
The producer captures each file before releasing that snapshot, verifies size and hashes the captured
bytes, then seals the package. A missing, changed or unreadable object is an `attachment_unreadable`
exclusion; dependent file references become null or their dependent records receive an exclusion.
MSP-owned stores, commercial records, credential vaults and provider secrets remain excluded with reasons.
The manifest's export interval brackets the database snapshot and file capture.

Fresh Alga workspace imports use the normal AMP stager, identity ledger and domain appliers with
`createTargetTenant`, `deactivateImportedUsers`, `requireReauthForConnections` and `pauseDispatch`.
Users stay inactive; credentials, sessions, provider bindings and source relationships are not recreated.
Workflows stay paused. Calendar entries and appointment requests are cancelled, with original state
retained in staging for review. Workflow task history becomes inert audit evidence. Nothing automatically
activates the restored tenant. Installation operators review the import report and configure new connections.

### Content references and cyclic conversations

Semantic links in Markdown/HTML, Tiptap and BlockNote content use
`amp://<entity>/<percent-encoded-package-record-id>/<representation>#fragment`.
The supported entities are `files`, `documents`, `attachments` and `exclusions` (never `protected_files`);
representations are `view`, `download`, `thumbnail`, `preview` and `content`.
Consumers resolve these identities through the package, never as filesystem paths or network
requests. Unknown identities, query strings, credentials and malformed AMP URIs are invalid.
An exclusion link communicates an unavailable target; consumers display an unavailable-content
placeholder. Literal prose, code blocks and external URLs are unchanged. Producers discard
source request queries (which may carry temporary authorization) when canonicalizing local links.

Conversation threads refer to their root message, and messages refer to their thread. The two
root-message edges are deferred references: validate both ends before application, allocate the
thread identity before its messages, and bind the root after identity creation. All other required
references follow dependency order; self-referential hierarchies must be acyclic. A thread has
exactly one ticket or work-item parent and a root message of the corresponding kind.
