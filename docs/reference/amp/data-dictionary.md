# AMP v2 data dictionary

Types are SQLite storage classes; all text is UTF-8. "Opaque id" means a UUID
or producer-chosen string of at most 256 bytes, never an Alga database ID.
Limits from [security.md](security.md) apply to every text value.

## amp_manifest

The manifest has exactly one row. `attachments_sha256` is required and covers
the sorted unique digest/size index as specified in [spec.md](spec.md).

## Shared entity columns

Every entity table starts with the same identity columns:

| Column | Type | Required | Meaning |
| --- | --- | --- | --- |
| `package_record_id` | TEXT | yes | Primary key within this package; referenced by other records |
| `source_record_id` | TEXT | yes | The record's key in the source system; idempotency anchor |
| `external_identifier_namespace` | TEXT | yes | Source system + instance namespace (see [source-keys.md](source-keys.md)) |
| `created_at` | TEXT | no | Source creation time, RFC 3339 UTC |
| `updated_at` | TEXT | no | Source last-modified time, RFC 3339 UTC |
| `extension_json` | TEXT | no | Bounded JSON with preserved non-canonical source data |

## organizations

The neutral term for an Alga *client* — every source system calls these
accounts, companies, or organizations.

| Column | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Organization display name |
| `website` | no | URL as text |
| `phone` | no | Phone number as text, source formatting preserved |

## locations

| Column | Required | Meaning |
| --- | --- | --- |
| `organization_package_record_id` | yes | Owning organization |
| `name` | yes | Location label, e.g. "Headquarters" |
| `address_line1` / `address_line2` | no | Street address |
| `city` / `region` / `postal_code` | no | Locality fields as text |
| `country_code` | no | ISO 3166-1 alpha-2, uppercase |
| `phone` | no | Phone number as text |

## contacts

| Column | Required | Meaning |
| --- | --- | --- |
| `organization_package_record_id` | no | Owning organization; orphans are placed at preflight |
| `location_package_record_id` | no | Contact's location |
| `first_name` / `last_name` | no | Name parts; at least one should be present for a useful record |
| `email` | no | Email address as text; matches an existing contact of the same client at preflight (trimmed, case-insensitive). See [source-keys.md](source-keys.md) |
| `phone` | no | Phone number as text |
| `title` | no | Job title |

## tickets

| Column | Required | Meaning |
| --- | --- | --- |
| `organization_package_record_id` | no | Requesting organization |
| `location_package_record_id` | no | Ticket location |
| `requester_package_record_id` | no | Requesting contact |
| `title` | yes | Ticket summary |
| `description` | no | Ticket body text |
| `status_name` | no | Source status *name*; mapped to an Alga status at preflight |
| `priority_name` | no | Source priority *name*; mapped at preflight |
| `category_name` | no | Source category name |
| `closed_at` | no | Source closure time, RFC 3339 UTC |
| `source_ticket_number` | no | The source system's own human ticket number (added in 2.1). A consumer records it as the imported ticket's origin identity, so the old number stays visible and searchable. Only a whole-tenant transfer between Alga installations also restores it as `ticket_number` |

## ticket_comments

| Column | Required | Meaning |
| --- | --- | --- |
| `ticket_package_record_id` | yes | Owning ticket |
| `author_package_record_id` | no | Authoring contact; absent means a source user or system note |
| `body` | yes | Comment text |
| `is_internal` | no | `1` for internal notes, `0` for client-visible comments |
| `author_name` | no | The writer's name when they match no contact; shown as text. A consumer never creates or guesses a user from it |
| `author_organization` | no | The writer's organization, shown beside the name. Carry it only where the source states it: with no organization, the import shows the name beside the system the history came from rather than claiming an employer |

The shared `created_at` is the comment's own time in the source system. A
consumer stores the comment with it, so an imported conversation keeps its
original order and dates.

## assets

| Column | Required | Meaning |
| --- | --- | --- |
| `organization_package_record_id` | no | Owning organization |
| `location_package_record_id` | no | Asset location |
| `name` | yes | Asset display name |
| `asset_type_name` | no | Source asset type *name*; mapped to an Alga asset type at preflight |
| `serial_number` | no | Serial number as text |
| `manufacturer` / `model` | no | Hardware identity as text |
| `purchase_date` | no | `YYYY-MM-DD` |

Assets also carry an optional human tag (`asset_tag`, preferred, or the legacy `tag`; kept verbatim on apply and used as a match key), warranty end date, typed assignee and notes-document references. Declared inventory attributes use `custom_field_values`; type schemas travel in `asset_kinds.fields`.

## contracts

| Column | Required | Meaning |
| --- | --- | --- |
| `organization_package_record_id` | yes | Owning organization |
| `name` | yes | Agreement name |
| `description` / `status` | no | Source details. Imported agreements start as inactive drafts. |
| `starts_on` / `ends_on` | no | Calendar dates |
| `billing_frequency` / `currency` | no | Cadence (`weekly`, `monthly`, `quarterly` or `annually`) and ISO currency code. Connectors keep the source wording in `extension_json` as `__billing_frequency_text`. An unsupported cadence becomes `monthly` on the draft, with a warning. Rates and limits stay in `extension_json`. |

## time_entries

| Column | Required | Meaning |
| --- | --- | --- |
| `ticket_package_record_id` | yes | Owning ticket |
| `technician_email` / `technician_external_identifier` / `technician_name` | no | Identity for explicit MSP user mapping. Unmapped entries are skipped. |
| `starts_at` | yes | UTC start timestamp |
| `ends_at` / `duration_minutes` | no | UTC end timestamp or nonnegative whole minutes from the start |
| `notes` | no | Technician notes |
| `billable` | no | Source flag (0 or 1). Imported entries always have zero billable minutes. |

## products

Money is an integer in minor units (cents for USD, whole yen for JPY) plus an
ISO 4217 code. A null currency means the tenant billing currency at apply time.

| Column | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Product name |
| `sku` | no | Natural duplicate key: a product with the same trimmed SKU already in the tenant is matched and left unchanged |
| `category_name` | no | Source category, stored as the product's free-text category (no category is created) |
| `unit_of_measure` | no | Unit label |
| `price_minor` / `price_currency` | no | Sell price in minor units and its currency |
| `cost_minor` / `cost_currency` | no | Cost in minor units and its currency |
| `description` | no | Free text |
| `is_active` | no | `1` active (default), `0` inactive |

## vendor_products

A vendor's offer for a product (a distributor price-list row). There is no
`vendors` table: the vendor is created or matched by trimmed, case-insensitive
`vendor_name` when the row is applied. The upsert key is (vendor, product).

| Column | Required | Meaning |
| --- | --- | --- |
| `product_package_record_id` | one of these two | The `products` row this offer is for |
| `product_sku` | one of these two | Fallback: an existing or staged product with this SKU |
| `vendor_name` | yes | Vendor name |
| `vendor_sku` | no | The vendor's own SKU |
| `unit_cost_minor` / `cost_currency` | no | Contract cost in minor units and its currency |
| `lead_time_days` | no | 0–3650 |
| `is_preferred` | no | `1` marks the preferred offer; at most one per product (others are demoted) |

## external_identifiers

Additional namespaced identifiers for any entity record — for example the same
organization's key in an RMM and an accounting system.

| Column | Required | Meaning |
| --- | --- | --- |
| `package_record_id` | yes | Row key within the package |
| `entity_type` | yes | One of the entity table names |
| `entity_package_record_id` | yes | The record this identifier belongs to |
| `namespace` | yes | Identifier namespace |
| `value` | yes | Identifier value |

## custom_field_values

Preserved source custom fields. Alga stores them for reporting; it never maps
them onto tenant custom fields automatically.

| Column | Required | Meaning |
| --- | --- | --- |
| `package_record_id` | yes | Row key within the package |
| `entity_type` | yes | One of the entity table names |
| `entity_package_record_id` | yes | The record the value belongs to |
| `field_name` | yes | Source field name |
| `value_json` | yes | JSON-encoded value, bounded like `extension_json` |

## package_diagnostics

Producer warnings, displayed but never treated as validation.

| Column | Required | Meaning |
| --- | --- | --- |
| `package_record_id` | yes | Row key within the package |
| `severity` | yes | `info` or `warning` |
| `code` | yes | Producer-defined stable code |
| `message` | yes | Human-readable explanation |
| `entity_type` / `entity_package_record_id` | no | The record the diagnostic concerns |

## attachments

The binary is stored at `attachments/<sha256-prefix>/<sha256>` in the ZIP.
The same content digest may have more than one owner row.

| Column | Required | Meaning |
| --- | --- | --- |
| `package_record_id` | yes | Attachment association row key |
| `entity_type` / `entity_package_record_id` | yes | Owning entity record |
| `sha256` | yes | Lowercase digest of the expanded file bytes |
| `size` | yes | Expanded byte size, at most 100 MiB |
| `media_type` / `file_name` | no | Descriptive source metadata; neither is used to form a path |

An attachment of an invoice whose key is `invoice-pdf-rendered:<invoice id>` is a PDF that was rendered for the export
because no stored PDF could be confirmed as the issued one. It may differ from what the client received, and its file
name says so. The key `invoice-pdf-stored:<invoice id>` is a stored PDF that has no document, as before August 2026: the
same bytes as its file record. Both belong to the invoice itself; any other stored PDF belongs to its document.

## protected_files

AMP 2.14. A published file of a named ticket conversation, written by the tenant owner's export only.
The binary is stored like an attachment's. No record of the package owns it (see the
[spec](spec.md#protected-files)).

| Column | Required | Meaning |
| --- | --- | --- |
| `package_record_id` | yes | `protected-file:<file_id>` |
| `file_id` | yes | The file's identity at the source |
| `conversation_id` | yes | The conversation it was published to; the conversation is not in the package |
| `audience` | yes | `organization_private` or `shared_it` |
| `ticket_source_record_id` | yes | The ticket, by its source identity |
| `ticket_package_record_id` | no | The ticket record, when the package holds it |
| `message_source_record_id` | no | The message that published the file; the message is not in the package |
| `file_name` / `media_type` | yes | Descriptive source metadata; neither is used to form a path |
| `sha256` | yes | Lowercase digest of the expanded file bytes |
| `size` | yes | Expanded byte size, at most 100 MiB |

## exclusions

An explicit declaration of content that could not or should not be exported.
This table is distinct from `package_diagnostics`.

| Column | Required | Meaning |
| --- | --- | --- |
| `package_record_id` | yes | Exclusion row key |
| `entity_type` / `entity_package_record_id` | no | Related entity when known |
| `reason` | yes | `msp_private`, `commercial`, `secret`, `deferred`, or `attachment_unreadable` |
| `detail` | yes | Human-readable explanation |

An export with files makes two kinds of statements about invoice PDFs, with fixed ids:

- `invoice-pdfs-rendered` (`deferred`): for how many finalized invoices and credit notes no stored PDF could be
  confirmed as the issued one, so that one was rendered for the export, and when
- `invoice-pdf-missing:<invoice id>` (`attachment_unreadable`): a finalized invoice or credit note without a PDF, one
  statement each. The record itself travels

## Workspace entities (AMP 2)

Every entity has the common identity and timestamp fields described above. Names ending in
`_package_record_id` reference another entity's opaque package identity. All such references are
validated before staging. Integer flags are 0/1; `*_at` fields are UTC timestamps except the time-of-day
fields in working/business hours; `*_on` and `date` are calendar dates. JSON business fields carry
JSON text, not native serialized rows. See the shipped row schemas for required fields and types.

| Entity | Business fields |
|---|---|
| `people` | `username`, `first_name`, `last_name`, `email`, `phone`, `timezone` |
| `work_boards` | `name`, `description` |
| `work_statuses` | `name`, `kind`, `item_kind`, `position`, `closed`, `board_package_record_id` |
| `work_priorities` | `name`, `position`, `color`, `item_kind` |
| `projects` | `name`, `description`, `starts_on`, `ends_on`, `state_package_record_id`, `organization_package_record_id`, `assignee_package_record_id`, `budget_hours` |
| `project_phases` | `project_package_record_id`, `name`, `description`, `starts_on`, `ends_on`, `state`, `position`, `sort_key` |
| `project_states` | `project_package_record_id`, `phase_package_record_id`, `status_package_record_id`, `name`, `position`, `visible`, `standard` |
| `work_items` | `phase_package_record_id`, `name`, `description`, `assignee_package_record_id`, `estimate_hours`, `actual_hours`, `due_at`, `state_package_record_id`, `priority_package_record_id`, `sort_key` |
| `work_dependencies` | `predecessor_package_record_id`, `successor_package_record_id`, `kind`, `lag_days`, `notes` |
| `work_checklists` | `work_item_package_record_id`, `name`, `description`, `assignee_package_record_id`, `completed`, `due_at`, `position` |
| `work_messages` | `work_item_package_record_id`, `author_package_record_id`, `body`, `markdown`, `thread_package_record_id`, `parent_package_record_id` |
| `work_reactions` | `message_package_record_id`, `author_package_record_id`, `emoji` |
| `time_periods` | `starts_on`, `ends_on`, `closed` |
| `time_sheets` | `person_package_record_id`, `period_package_record_id`, `state`, `notes`, `submitted_at`, `approved_at` |
| `time_records` | `person_package_record_id`, `sheet_package_record_id`, `starts_at`, `ends_at`, `notes`, `work_date`, `timezone`, `state`, `ticket_package_record_id`, `work_item_package_record_id`, `billable_minutes`, `service_package_record_id`, `contract_line_package_record_id`, `tax_region`, `tax_rate_package_record_id` |
| `time_comments` | `sheet_package_record_id`, `author_package_record_id`, `body`, `approver` |
| `calendar_entries` | `title`, `starts_at`, `ends_at`, `state`, `notes`, `recurrence`, `recurring`, `private`, `ticket_package_record_id`, `work_item_package_record_id` |
| `interactions` | `title`, `organization_package_record_id`, `contact_package_record_id`, `project_package_record_id`, `ticket_package_record_id`, `author_package_record_id`, `occurred_at`, `starts_at`, `ends_at`, `notes`, `category`, `visibility`, `kind_package_record_id` |
| `appointments` | `organization_package_record_id`, `contact_package_record_id`, `ticket_package_record_id`, `calendar_entry_package_record_id`, `date`, `time`, `duration_minutes`, `state`, `description`, `requester_name`, `requester_email`, `timezone`, `service_package_record_id` |
| `meetings` | `title`, `starts_at`, `ends_at`, `state`, `provider`, `appointment_package_record_id`, `interaction_package_record_id`, `calendar_entry_package_record_id` |
| `document_types` | `name`, `icon` |
| `documents` | `name`, `body`, `media_type`, `type_package_record_id`, `author_package_record_id`, `folder`, `client_visible`, `file_package_record_id`, `audience` (2.15) |
| `document_revisions` | `document_package_record_id`, `revision`, `active`, `author_package_record_id` |
| `document_text` | `document_package_record_id`, `body`, `author_package_record_id` |
| `document_blocks` | `document_package_record_id`, `revision_package_record_id`, `blocks` |
| `knowledge_articles` | `document_package_record_id`, `slug`, `kind`, `audience`, `state`, `review_due_at`, `review_days`, `published_at` |
| `knowledge_relations` | `source_package_record_id`, `target_package_record_id`, `kind` |
| `workflow_definitions` | `name`, `description`, `trigger`, `definition`, `revision`, `state`, `schema_ref` |
| `workflow_versions` | `workflow_package_record_id`, `revision`, `definition`, `schema`, `published_at` |
| `workflow_forms` | `name`, `description`, `revision`, `state`, `category` |
| `workflow_form_schemas` | `form_package_record_id`, `schema`, `layout`, `defaults` |
| `workflow_task_types` | `name`, `description`, `form_package_record_id`, `kind` |
| `workflow_tasks` | `title`, `description`, `type_package_record_id`, `state`, `priority`, `due_at`, `completed_at`, `response` |
| `workflow_history` | `task_package_record_id`, `action`, `previous_state`, `state`, `author_package_record_id`, `author_name`, `occurred_at`, `details` |
| `teams` | `name`, `manager_package_record_id` |
| `roles` | `name`, `description`, `internal`, `external` |
| `permissions` | `resource`, `action`, `description`, `internal`, `external` |
| `ticket_checklists` | `ticket_package_record_id`, `name`, `description`, `assignee_package_record_id`, `completed`, `position` |
| `ticket_reactions` | `message_package_record_id`, `author_package_record_id`, `emoji` |
| `business_calendars` | `name`, `timezone`, `default`, `always_open` |
| `business_hours` | `calendar_package_record_id`, `weekday`, `starts_at`, `ends_at`, `enabled` |
| `holidays` | `calendar_package_record_id`, `name`, `date`, `recurring` |
| `service_policies` | `name`, `description`, `calendar_package_record_id`, `default` |
| `service_targets` | `policy_package_record_id`, `priority_package_record_id`, `response_minutes`, `resolution_minutes`, `always_open` |
| `time_change_requests` | `sheet_package_record_id`, `time_record_package_record_id`, `author_package_record_id`, `body`, `handled_at` |
| `availability` | `kind`, `person_package_record_id`, `weekday`, `starts_at`, `ends_at`, `available`, `buffer_before`, `buffer_after` |
| `availability_exceptions` | `person_package_record_id`, `date`, `available`, `reason` |
| `document_folders` | `path`, `name`, `parent_package_record_id`, `client_visible`, `target_type`, `target_id`, `audience` (2.15) |
| `knowledge_reviewers` | `article_package_record_id`, `person_package_record_id`, `state`, `notes`, `assigned_at`, `reviewed_at` |
| `knowledge_templates` | `name`, `description`, `kind`, `body`, `default` |
| `files` | `name`, `media_type`, `size`, `uploader_package_record_id` |
| `meeting_artifacts` | `meeting_package_record_id`, `document_package_record_id`, `file_package_record_id`, `kind` |
| `document_links` | `document_package_record_id`, `target_type`, `target_id` |
| `interaction_kinds` | `name`, `icon` |
| `service_types` | `name`, `description`, `active` |
| `services` | `name`, `description`, `unit`, `type_package_record_id`, `active` |
| `team_memberships` | `team_package_record_id`, `person_package_record_id`, `role` |
| `person_roles` | `person_package_record_id`, `role_package_record_id` |
| `role_grants` | `role_package_record_id`, `permission_package_record_id` |
| `calendar_assignees` | `calendar_entry_package_record_id`, `person_package_record_id` |
| `working_hours` | `person_package_record_id`, `weekday`, `starts_at`, `ends_at`, `working` |
| `project_ticket_links` | `project_package_record_id`, `phase_package_record_id`, `work_item_package_record_id`, `ticket_package_record_id` |
| `conversation_threads` | `ticket_package_record_id`, `work_item_package_record_id`, `audience`, `internal`, `reply_count`, `last_activity_at`, `root_ticket_message_package_record_id`, `root_work_message_package_record_id` |
| `conversation_files` | `ticket_package_record_id`, `message_package_record_id`, `document_package_record_id`, `state` |
| `workspaces` | `name`, `email`, `phone`, `industry` |
| `work_categories` | `name`, `parent_package_record_id`, `board_package_record_id`, `position` |
| `ticket_assignments` | `ticket_package_record_id`, `assignee_package_record_id`, `person_package_record_id`, `role`, `assigned_at` |
| `work_assignments` | `work_item_package_record_id`, `assignee_package_record_id`, `person_package_record_id`, `role`, `assigned_at` |
| `checklist_templates` | `name`, `description`, `active` |
| `checklist_template_items` | `template_package_record_id`, `name`, `description`, `position`, `required` |
| `checklist_rules` | `template_package_record_id`, `board_package_record_id`, `category_package_record_id`, `priority_package_record_id`, `enabled` |
| `time_rules` | `start_day`, `frequency`, `frequency_unit`, `active`, `effective_on`, `expires_on`, `end_day` |
| `asset_kinds` | `slug`, `name`, `icon`, `fields`, `builtin`, `position` |
| `asset_workstations` | `asset_package_record_id`, `os`, `os_version`, `cpu`, `cores`, `memory_gb`, `storage_kind`, `storage_gb`, `gpu`, `software`, `system` |
| `asset_servers` | `asset_package_record_id`, `os`, `os_version`, `cpu`, `cores`, `memory_gb`, `storage`, `raid`, `virtual`, `hypervisor`, `interfaces`, `software`, `system` |
| `asset_network_devices` | `asset_package_record_id`, `kind`, `address`, `ports`, `firmware`, `poe`, `vlans`, `port_config` |
| `asset_printers` | `asset_package_record_id`, `model`, `address`, `networked`, `color`, `duplex`, `paper_size`, `supplies` |
| `asset_mobile_devices` | `asset_package_record_id`, `os`, `os_version`, `model`, `imei`, `phone`, `carrier`, `supervised`, `applications` |
| `software` | `name`, `publisher`, `category`, `kind`, `managed`, `security_relevant` |
| `software_installations` | `asset_package_record_id`, `software_package_record_id`, `version`, `installed_at`, `path`, `size`, `first_seen_at`, `last_seen_at`, `current`, `removed_at` |
| `asset_facts` | `asset_package_record_id`, `kind`, `namespace`, `key`, `label`, `text`, `number`, `flag`, `value`, `source` |
| `asset_changes` | `asset_package_record_id`, `actor_package_record_id`, `kind`, `changes`, `occurred_at` |
| `asset_relationships` | `parent_package_record_id`, `child_package_record_id`, `kind` |
| `asset_service_records` | `asset_package_record_id`, `ticket_package_record_id`, `kind`, `description`, `details`, `performed_on`, `next_on`, `person_package_record_id` |
| `asset_maintenance_rules` | `asset_package_record_id`, `name`, `description`, `kind`, `frequency`, `interval`, `configuration`, `last_at`, `next_at`, `active`, `creator_package_record_id` |
| `asset_maintenance_records` | `rule_package_record_id`, `asset_package_record_id`, `kind`, `description`, `data`, `performed_at`, `person_package_record_id` |
| `asset_maintenance_occurrences` | `rule_package_record_id`, `asset_package_record_id`, `due_on`, `state`, `ticket_package_record_id`, `history_package_record_id`, `skip_reason`, `closed_at` |
| `asset_documents` | `asset_package_record_id`, `document_package_record_id`, `notes`, `creator_package_record_id` |
| `asset_tickets` | `asset_package_record_id`, `ticket_package_record_id`, `kind`, `notes`, `creator_package_record_id` |
| `contact_phone_labels` | `label` |
| `contact_email_labels` | `label` |
| `contact_phones` | `contact_package_record_id`, `number`, `kind`, `label_package_record_id`, `default`, `position`, `extension` |
| `contact_emails` | `contact_package_record_id`, `email`, `kind`, `label_package_record_id`, `position` |
| `historical_people` | `name`, `organization` |
| `work_severities` | `name` |
| `work_urgencies` | `name` |
| `work_impacts` | `name` |
| `work_activity` | `ticket_package_record_id`, `kind`, `actor_name`, `actor_organization`, `occurred_at`, `changes`, `details` |
| `handoff_activity` | `ticket_package_record_id`, `revision`, `kind`, `actor_name`, `actor_organization`, `note`, `audience`, `occurred_at` |
| `asset_links` | `asset_package_record_id`, `target_type`, `target_id`, `kind`, `notes` |
| `time_period_kinds` | `name`, `description` |
| `service_policy_settings` | `pause_awaiting_client` |
| `service_policy_alerts` | `policy_package_record_id`, `percentage`, `kind`, `assignee`, `manager`, `escalation_manager`, `channels` |
| `service_categories` | `name`, `description`, `active`, `position` |
| `document_folder_rules` | `kind`, `path`, `name`, `client_visible`, `position` |
| `billing_contracts` | `name`, `description`, `billing_frequency`, `active` |
| `client_contracts` | `contract_package_record_id`, `organization_package_record_id`, `starts_on`, `ends_on`, `active` |
| `contract_lines` | `contract_package_record_id`, `name`, `description`, `billing_frequency`, `line_kind`, `custom`, `active`, `overtime_enabled`, `overtime_rate`, `overtime_threshold_hours`, `after_hours_enabled`, `after_hours_multiplier` |
| `contract_line_services` | `contract_line_package_record_id`, `service_package_record_id`, `quantity`, `custom_rate_minor` |
| `contract_line_service_configs` | `contract_line_package_record_id`, `service_package_record_id`, `configuration_kind`, `custom_rate`, `quantity` |
| `tax_regions` | `code`, `name`, `active` |
| `tax_rates` | `region_package_record_id`, `percentage`, `description`, `starts_on`, `ends_on` |
| `tax_rate_components` | `rate_package_record_id`, `name`, `rate`, `sequence`, `compound`, `starts_on`, `ends_on` |
| `service_prices` | `effective_date`, `service_package_record_id`, `currency_code`, `rate_minor` |
| `invoices` | `organization_package_record_id`, `client_contract_package_record_id`, `number`, `invoice_date`, `due_date`, `currency_code`, `subtotal_minor`, `tax_minor`, `total_minor`, `credit_applied_minor`, `state`, `manual`, `purchase_order_number`, `tax_source`, `finalized_at` |
| `invoice_charges` | `invoice_package_record_id`, `service_package_record_id`, `client_contract_package_record_id`, `description`, `quantity`, `unit_price_minor`, `total_minor`, `tax_minor`, `net_minor`, `tax_region`, `tax_rate_percent`, `taxable`, `manual`, `discount`, `discount_kind`, `discount_percentage` |
| `invoice_charge_details` | `charge_package_record_id`, `service_package_record_id`, `configuration_package_record_id`, `quantity`, `rate_minor`, `service_period_start`, `service_period_end`, `billing_timing` |
| `quotes` | `organization_package_record_id`, `contact_package_record_id`, `number`, `title`, `description`, `quote_date`, `valid_until`, `state`, `revision`, `currency_code`, `subtotal_minor`, `discount_total_minor`, `tax_minor`, `total_minor`, `purchase_order_number`, `client_notes`, `terms`, `sent_at`, `accepted_at`, `rejected_at`, `expired_at`, `converted_at` |
| `quote_items` | `quote_package_record_id`, `service_package_record_id`, `description`, `quantity`, `unit_price_minor`, `total_minor`, `tax_minor`, `net_minor`, `unit_of_measure`, `position`, `optional`, `selected`, `recurring`, `billing_frequency`, `discount`, `discount_kind`, `discount_percentage`, `taxable`, `tax_region` |

`document_links.target_type` names an AMP entity table and `target_id` must resolve to a record
in that table. This is a typed polymorphic relationship, not a native entity discriminator. A filed
PDF or an uploaded contract names `invoices`, `quotes` or `billing_contracts`.
`document_folders.target_type` and `target_id` name the record a folder belongs to in the same way.
Both are empty on a folder of the whole workspace. A `path` is unique per owner, not per package. A
consumer that does not find the owner leaves the folder out and reports it. Packages made before these
columns existed have neither; their folders with equal paths are one folder.
`document_folder_rules.kind` names an AMP entity table in the same way; a rule that files content
AMP has no entity for carries the producer's own value under the `native:` namespace
(`native:contract`), which a consumer either restores natively or reports as unsupported. A bare
value outside AMP's vocabulary is not conforming.
`time_records` and `calendar_entries` may name a ticket or work item, never both.
`files.size` must equal its one attachment's size. Multiple file identities can share content;
there is one binary ZIP entry per digest. Other entities can own attachments directly.
Consumers that do not have a native domain must report that limitation rather than discard its records.

Workflow definitions/versions are authored business configuration. Execution claims, credentials,
sessions and live runs are not interchange entities. Workflow tasks and history carry historical
business evidence; an importer must not fabricate a runnable engine execution to accommodate them.

## Billing entities and money (AMP 2.7)

`billing_contracts` is the native contract of a tenant export. An external
agreement uses the core [`contracts`](#contracts) table and imports as an
inactive draft.

The billing entities above — contracts and their client assignments, contract
lines with their service membership and configuration, invoices with charges,
quotes with items, and the tax region/rate/component and service-price catalogs
— travel in tenant-owner exports. They do not make a financially complete
transfer. The ordinary partial-import engine reports them as **carried, not
applied**. Legacy workspace admission refuses populated billing entities. No
contract, invoice or quote is restored by that carried outcome.
For partial imports, `time_records` carries its billing fields and its
`contract_line_package_record_id` and `tax_rate_package_record_id` are deferred
edges, so an imported time record never points at a contract line or tax rate
that was not created — the column is simply left empty. The tax percentage the
entry was priced under is a property of that `tax_rates` record, not a copy on
the time record.

A `*_minor` column is an integer amount in the currency's **minor units**
(1050 USD minor units is $10.50), never a decimal, and may be negative for a
credit or a discount line. The currency is either the record's own
`currency_code` or the one it inherits through its required parent: an invoice
charge is always in its invoice's currency, a quote item in its quote's.
`AMP_MONEY_CURRENCY_SOURCES` records which of the two applies per entity, and
the spec suite refuses a money column with no currency to be denominated in.
The CSV bundle of an export writes a decimal column beside each `*_minor`
column, converted with that currency's own exponent.

The CSV writer resolves `contract_line_services.custom_rate_minor` through
its line and contract. For USD, 15000 yields 150.00 in the adjacent
`custom_rate` column. A reusable template without a contract currency
keeps the integer and leaves the decimal empty. Configuration rates and
overtime rates already use decimal units.

`contract_lines`.`contract_package_record_id` names the contract a line belongs
to; it is empty only for a reusable line template that belongs to no contract.
A line's service membership is `contract_line_services`, its per-service
configuration `contract_line_service_configs`. A charge reaches its contract
lines through `invoice_charge_details.configuration_package_record_id` and
then `contract_line_service_configs.contract_line_package_record_id`.
Each detail retains its own service period (calendar dates), billing timing,
quantity and rate in the invoice's currency. A charge can aggregate multiple
details with different configurations or periods; manual charges may have no
details. There is no native parent-charge relationship or single contract line
or service period on a charge, so AMP does not invent those fields.

`service_prices.effective_date` distinguishes historical, current and scheduled
prices for the same service and currency. Legacy baseline prices carry
`1970-01-01`; the exporter retains all dated prices, including future changes.

### Financial history

| Entity | Native table | Relationships and amounts |
| --- | --- | --- |
| `billing_profiles` | `client_billing_profiles` | Client, billing contact/location, default partition and non-secret billing preferences |
| `invoice_payments` | `invoice_payments` | Required invoice, `amount_minor`, payment method/date/status and historical reference |
| `financial_transactions` | `transactions` | Client, invoice, billing profile, deferred parent/related transactions, type/status, `amount_minor`, `balance_after_minor`, currency and expiry |
| `credits` | `credit_tracking` | Originating transaction, client, billing profile, `amount_minor`, `remaining_minor`, currency and expiration state |
| `credit_allocations` | `credit_allocations` | Required transaction/invoice, billing profile and `amount_minor` in the invoice currency |
| `invoice_time_links` | `invoice_time_entries` | Required invoice/time entry and optional charge |

`invoices` also carries `billing_profile_package_record_id`.
The following fields supplement the common record identity and timestamps.

| Entity | AMP fields |
| --- | --- |
| `billing_profiles` | `organization_package_record_id`, `name`, `default`, `system_default`, `active`, `bills_separately`, `bill_to_name`, `location_package_record_id`, `contact_package_record_id`, `billing_email`, `tax_exempt`, `tax_exemption_certificate`, `tax_id_number`, `purchase_order_number`, `purchase_order_required`, `delivery_method`, `billing_cycle`, `payment_terms`, `preferred_payment_method` |
| `invoice_payments` | `invoice_package_record_id`, `amount_minor`, `method`, `paid_at`, `reference_number`, `notes`, `state` |
| `financial_transactions` | `organization_package_record_id`, `invoice_package_record_id`, `billing_profile_package_record_id`, `amount_minor`, `currency_code`, `kind`, `description`, `reference_number`, `state`, `balance_after_minor`, `expires_at`, `related_package_record_id`, `parent_package_record_id` |
| `credits` | `organization_package_record_id`, `transaction_package_record_id`, `billing_profile_package_record_id`, `amount_minor`, `remaining_minor`, `currency_code`, `expires_at`, `expired` |
| `credit_allocations` | `transaction_package_record_id`, `invoice_package_record_id`, `billing_profile_package_record_id`, `amount_minor` |
| `invoice_time_links` | `invoice_package_record_id`, `time_package_record_id`, `charge_package_record_id` |

Invoice payments inherit currency through their invoice. Transactions and
credits carry their own currency. Existing numeric credit/allocation columns
already store minor units; `2500.00` becomes 2500, while `2500.25` fails export.
Amounts outside JavaScript's safe integer range also fail. Missing optional
financial references generate an explicit exclusion rather than being silently
detached from their billing owner.

Exports exclude payment and transaction metadata, provider authorization
state and accounting bindings.

### Contract, pricing and link fields

| Entity | Additional fields |
| --- | --- |
| `time_records` | `billing_mode`, `invoiced`, `contract_line_source` |
| `services` | `billing_method`, `default_rate`, `tax_rate_package_record_id`, `category_package_record_id` |
| `billing_contracts` | `currency_code`, `state`, `template`, `organization_package_record_id`, `starts_at`, `ends_at`, `renewal_of_package_record_id`, `system_default` |
| `client_contracts` | `billing_profile_package_record_id`, `state`, `purchase_order_number`, `purchase_order_required`, `purchase_order_amount`, `credit_drawdown_opt_out`, `renewal_mode`, `renewal_term_months`, `notice_period_days` |
| `contract_lines` | `billing_profile_package_record_id`, `location_package_record_id`, `category_package_record_id`, `billing_timing`, `cadence_owner`, `billing_cycle_alignment`, `enable_proration`, `custom_rate`, `minimum_billable_time`, `round_up_to_nearest`, `template`, `position`, `starts_on`, `ends_on` |
| `tax_rates` | `currency_code`, `tax_type`, `country_code`, `active`, `composite`, `reverse_charge`, `cap_amount` |
| `service_prices` | `retired`, `position` |
| `invoices` | `project_package_record_id`, `ticket_package_record_id`, `invoice_type`, `prepayment`, `payment_method`, `billing_period_start`, `billing_period_end`, `exchange_rate_basis_points` |
| `invoice_charges` | `billing_profile_package_record_id`, `location_package_record_id`, `applies_to_charge_package_record_id`, `applies_to_service_package_record_id`, `billing_charge_type`, `tax_treatment` |
| `quotes` | `parent_quote_package_record_id`, `converted_invoice_package_record_id`, `converted_contract_package_record_id`, `template`, `tax_source` |
| `quote_items` | `applies_to_item_package_record_id`, `applies_to_service_package_record_id`, `tax_rate`, `billing_method` |

A tenant-owner workspace describes its profile and file selection in
`workspaces.extension_json`. The `currency` key preserves the explicit tenant default currency or null
when no setting exists. `organizations.extension_json.billing` carries client
currency, tax exemption, billing cycle, payment terms, billing email, delivery
method and preferred payment method. Auto-invoicing stays disabled.
The installation verifies provenance separately.
For a full transfer the worker restores billing rows and resolves time, tax
and contract references before reconciliation.

`contract_line_service_configs.extension_json.pricing` contains arrays of
fixed, hourly, per-user-type, bucket, usage and rate-tier details for one configuration.
The allowlist in `workspacePricing.ts` defines the exact seven child projections.
Missing arrays or unexpected fields block admission.

`financial_transactions.extension_json` carries only credit provenance.
`applied_credits` and `restored_credits` contain a credit reference (`creditId`)
and a nonnegative minor-unit `amount`. The optional `reversal_of`,
`source_credit_id`, `source_invoice_id`, `transfer_from` and `transfer_to`
are package references remapped through the ledger. Provider metadata,
payment credentials and accounting bindings remain excluded.

### Tax, usage and recurring period fields

| Entity | AMP fields |
| --- | --- |
| `people` | `principal_type`, `contact_package_record_id`, `inactive` |
| `client_tax_settings` | `organization_package_record_id`, `billing_profile_package_record_id`, `reverse_charge`, `tax_source` |
| `client_tax_rates` | `organization_package_record_id`, `rate_package_record_id`, `location_package_record_id`, `default` |
| `usage_records` | `organization_package_record_id`, `service_package_record_id`, `contract_line_package_record_id`, `used_at`, `quantity_decimal`, `invoiced`, `tax_region`, `contract_line_source`, `unresolved_reason`, `acknowledged_at`, `acknowledged_by_package_record_id`, `comments` |
| `invoice_usage_links` | `invoice_package_record_id`, `usage_package_record_id` |
| `recurring_periods` | `contract_line_package_record_id`, `invoice_package_record_id`, `charge_package_record_id`, `detail_package_record_id`, `supersedes_package_record_id`, `linked_at`, `revision`, `period_key`, `charge_family`, `cadence_owner`, `due_position`, `state`, `service_period_start`, `service_period_end`, `invoice_window_start`, `invoice_window_end`, `activity_window_start`, `activity_window_end`, `provenance_kind`, `rule_version`, `reason`, `timing` |

Owner extensions preserve client inactivity and tax region in organization
billing defaults, contact inactivity and location region codes. The original
principal state stays in staging while every imported login remains disabled.
Project deposits retain `project_billing_credit_kind` and a remapped
`project_id`. Usage quantities use exact decimal strings. The worker
rebuilds schedule keys from target identities and retains the source period
key. Only assignment boundary and anchor date timing metadata are supported.
Execution keys and provider credentials are excluded.

### Prepaid hours, project billing and document detail

These entities are restored by a full transfer like the other billing entities.

| Entity | Native table | AMP fields |
| --- | --- | --- |
| `payment_terms` | `tenant_payment_terms` | `code`, `name`, `active`, `kind`, `days`, `position` |
| `units_of_measure` | `tenant_units_of_measure` | `code`, `label`, `kind`, `system` |
| `service_mode_prices` | `service_catalog_mode_defaults` | `service_package_record_id`, `billing_mode`, `currency_code`, `rate_minor` |
| `labor_cost_rates` | `user_cost_rates` | `person_package_record_id`, `rate_minor`, `effective_from`, `effective_to` |
| `contract_price_schedules` | `contract_pricing_schedules` | `contract_package_record_id`, `contract_line_package_record_id`, `effective_date`, `ends_on`, `duration_value`, `duration_unit`, `custom_rate_minor`, `notes` |
| `invoice_charge_fixed_details` | `invoice_charge_fixed_details` | `detail_package_record_id`, `base_rate`, `prorated`, `fair_value_minor`, `proportion`, `allocated_minor`, `tax_minor`, `tax_rate`, `taxable`, `tax_region` |
| `invoice_notes` | `invoice_annotations` | `invoice_package_record_id`, `author_package_record_id`, `body`, `internal` |
| `quote_activities` | `quote_activities` | `quote_package_record_id`, `kind`, `description`, `actor_package_record_id`, `details` |
| `quote_decisions` | `quote_decisions` | `quote_package_record_id`, `decision`, `method`, `actor_package_record_id`, `contact_package_record_id`, `signer_name`, `signer_email`, `signer_title`, `comment`, `selections`, `agreement_hash`, `agreement_version`, `content_fingerprint`, `ip_address`, `user_agent`, `decided_at`, `snapshot_id`, `snapshot_version`, `snapshot_content`, `snapshot_hash`, `snapshot_standard_layout_code` |
| `hour_blocks` | `hour_blocks` | `organization_package_record_id`, `service_package_record_id`, `contract_line_package_record_id`, `client_contract_package_record_id`, `invoice_package_record_id`, `charge_package_record_id`, `period_package_record_id`, `source_kind`, `state`, `total_minutes`, `remaining_minutes`, `hourly_rate_minor`, `purchase_amount_minor`, `currency_code`, `purchased_at`, `valid_from`, `expires_on`, `first_allocated_at`, `voided_at`, `voided_by_package_record_id`, `void_reason`, `notes` |
| `hour_block_allocations` | `hour_block_time_allocations` | `block_package_record_id`, `time_package_record_id`, `minutes` |
| `hour_block_services` | `hour_block_service_scopes` | `block_package_record_id`, `service_package_record_id` |
| `hour_block_history` | `hour_block_audit` | `block_package_record_id`, `kind`, `minutes_delta`, `reason`, `details` |
| `project_billing_configs` | `project_billing_configs` | `project_package_record_id`, `contract_package_record_id`, `billing_model`, `invoice_mode`, `currency_code`, `total_price_minor`, `cap_amount_minor`, `cap_behavior`, `cap_thresholds`, `deposit_treatment`, `taxable`, `tax_region` |
| `project_billing_entries` | `project_billing_schedule_entries` | `config_package_record_id`, `phase_package_record_id`, `invoice_package_record_id`, `charge_package_record_id`, `kind`, `description`, `amount_minor`, `percentage`, `frozen_amount_minor`, `trigger`, `trigger_date`, `state`, `ready_at`, `approved_by_package_record_id`, `approved_at`, `hold_reason`, `held_by_package_record_id`, `held_at`, `payment_before_work`, `position` |
| `project_billing_caps` | `project_billing_cap_usage` | `config_package_record_id`, `billed_minor`, `written_down_minor`, `notified_thresholds` |
| `project_phase_rates` | `project_phase_rate_overrides` | `phase_package_record_id`, `service_package_record_id`, `override_service_package_record_id`, `rate_minor` |
| `ticket_fixed_fees` | `ticket_fixed_fee_services` | `ticket_package_record_id`, `organization_package_record_id`, `service_package_record_id`, `invoice_package_record_id`, `quantity`, `rate_minor`, `currency_code`, `description`, `billed`, `billed_at` |

Further fields on entities described above:

| Entity | AMP fields |
| --- | --- |
| `billing_contracts` | `billing_timing`, `origin` |
| `client_contracts` | `use_tenant_renewal_defaults`, `renewal_due_action`, `decision_due_on`, `renewal_cycle_start`, `renewal_cycle_end`, `renewal_cycle_key`, `snoozed_until`, `assignee_package_record_id`, `last_action`, `last_action_by_package_record_id`, `last_action_at`, `last_action_note`, `automation_error`, `renewal_ticket_package_record_id`, `renewal_contract_package_record_id`, `renewal_board_package_record_id`, `renewal_status_package_record_id`, `renewal_priority_package_record_id`, `renewal_assignee_package_record_id`, `prepaid_replenishment_tier`, `prepaid_credit_replenishment_amount_minor`, `prepaid_bucket_replenishment_minutes`, `prepaid_replenishment_horizon_days` |
| `contract_lines` | `invoice_line_description`, `invoice_line_subtitle`, `rate_provenance` |
| `tax_rates` | `conditions` |
| `tax_rate_components` | `conditions` |
| `price_books` | `applied_at` |
| `invoices` | `credit_expires_at`, `prepayment_description`, `draft_revision`, `payment_term_code`, `payment_term_name`, `payment_term_rule`, `payment_term_source`, `due_date_overridden` |
| `invoice_charges` | `manual_credit`, `external_tax_minor`, `external_tax_code`, `external_tax_rate`, `unit_code`, `unit_label`, `profile_source`, `adjustment_kind`, `adjustment_revision`, `adjustment_scope`, `adjustment_base_minor`, `adjustment_reason`, `adjustment_period_start`, `adjustment_period_end`, `manual_details`, `bundle` |
| `quotes` | `internal_notes`, `terms_blocks`, `recurring_section_title`, `one_time_section_title`, `viewed_at`, `cancelled_at`, `archived_at`, `accepted_by_package_record_id`, `rejection_reason` |
| `quote_items` | `item_kind`, `item_name`, `item_sku`, `phase`, `cost_minor`, `cost_currency_code`, `location_package_record_id`, `catalog_description`, `catalog_description_edited` (2.17), `unit_code` |
| `invoice_time_links` | `snapshot` |
| `services` | `sku`, `unit_code`, `cost_minor`, `cost_currency_code` |
| `time_records` | `unresolved_reason`, `acknowledged_at`, `acknowledged_by_package_record_id` |
| `projects` | `billing_profile_package_record_id`, `service_package_record_id` |
| `project_phases` | `service_package_record_id` |
| `work_items` | `service_package_record_id` |
| `project_ticket_links` | `bill_under_project` |

`payment_terms.code` is the value clients, billing profiles, tenant defaults and
invoices store as their term, so it keeps its value at the destination.

A charge, a billed time link, a contract, a quote decision, a quote activity, a
tax rule, prepaid hour history, the address of an order, a return event and a client's credit eligibility each hold a JSON
document that can name other records. Those identities travel as package
references and are resolved once every record exists
(`workspaceJsonReferences.ts`). A link to a record the source had already deleted
is empty after the restore. An identity of a kind the format does not know is
cleared and declared, which blocks a full transfer.

`cost_minor` and the two internal rate columns `labor_cost_rates.rate_minor` and
`project_phase_rates.rate_minor` are plain integers in minor units: the product
keeps no currency the CSV writer could convert them with, or one that differs
from the document's.

`organizations.extension_json.billing` also carries `billing_type`,
`credit_limit`, `tax_id_number` and `tax_exemption_certificate`. The extensions of
`locations`, `tickets` and `assets` carry `billing_profile_package_record_id`, the
profile their work bills through. `workspaces.extension_json` carries the tenant's
billing defaults: `defaults` (credit expiry and application, zero-dollar handling,
renewal, quote validity and payment terms), `defaultReferences` (renewal ticket
board, status, priority and assignee, and the default time entry service),
`creditServiceTypes` and `defaultTaxRate`.

### Vendors, stock, orders, materials and layouts (AMP 2.8)

A tenant-owner export carries these, and a full transfer or a tenant import restores
them. Ordinary partial imports report them as carried, not applied, like every other
billing entity. The core entities [`products`](#products), [`vendor_products`](#vendor_products),
`stock_locations` and `product_stock` are something else: lists of another system, imported
into a tenant's own catalog and matched by SKU or name.

| Entity | Native table | AMP fields |
| --- | --- | --- |
| `suppliers` | `vendors` | `name`, `contact_name`, `email`, `phone`, `website`, `payment_terms`, `account_number`, `notes`, `active` |
| `supplier_items` | `vendor_products` | `supplier_package_record_id`, `service_package_record_id`, `supplier_sku`, `unit_cost_minor`, `currency_code`, `lead_time_days`, `preferred` |
| `inventory_locations` | `stock_locations` | `name`, `kind`, `organization_package_record_id`, `assignee_package_record_id`, `manager_package_record_id`, `default`, `active`, `address_line1`, `address_line2`, `city`, `region`, `postal_code`, `country_code` |
| `inventory_settings` | `product_inventory_settings` | `service_package_record_id`, `track_stock`, `serialized`, `kit`, `creates_asset`, `reorder_point`, `reorder_quantity`, `average_cost_minor`, `currency_code`, `kit_pricing`, `kit_price_minor`, `location_package_record_id`, `supplier_package_record_id`, `asset_kind`, `asset_details`, `asset_ownership`, `asset_role`, `requestable` |
| `kit_components` | `kit_components` | `kit_package_record_id`, `component_package_record_id`, `quantity` |
| `inventory_levels` | `stock_levels` | `service_package_record_id`, `location_package_record_id`, `on_hand`, `reserved`, `held`, `reorder_point` |
| `inventory_units` | `stock_units` | `service_package_record_id`, `serial_number`, `mac_address`, `state`, `location_package_record_id`, `organization_package_record_id`, `asset_package_record_id`, `sales_order_line_package_record_id`, `staging_line_package_record_id`, `purchase_order_package_record_id`, `warranty_expires_at`, `warranty_term`, `loan_due_at`, `unit_cost_minor`, `currency_code`, `received_at`, `delivered_at`, `notes` |
| `inventory_movements` | `stock_movements` | `kind`, `occurred_at`, `service_package_record_id`, `unit_package_record_id`, `from_location_package_record_id`, `to_location_package_record_id`, `quantity`, `unit_cost_minor`, `cost_of_goods_minor`, `currency_code`, `reason`, `person_package_record_id`, `source_kind`, `purchase_order_package_record_id`, `sales_order_package_record_id`, `transfer_package_record_id`, `return_package_record_id`, `ticket_material_package_record_id`, `project_material_package_record_id`, `contract_package_record_id`, `count_package_record_id` |
| `inventory_transfers` | `stock_transfers` | `from_location_package_record_id`, `to_location_package_record_id`, `state`, `dispatched_by_package_record_id`, `dispatched_at`, `received_by_package_record_id`, `received_at`, `notes` |
| `inventory_transfer_lines` | `stock_transfer_lines` | `transfer_package_record_id`, `service_package_record_id`, `unit_package_record_id`, `quantity` |
| `inventory_counts` | `count_sessions` | `location_package_record_id`, `state`, `creator_package_record_id`, `approved_by_package_record_id`, `started_at`, `submitted_at`, `approved_at`, `notes` |
| `inventory_count_lines` | `count_lines` | `count_package_record_id`, `service_package_record_id`, `expected`, `expected_serials`, `counted`, `counted_serials`, `counted_at`, `counted_by_package_record_id` |
| `returns` | `rma_cases` | `number`, `kind`, `state`, `organization_package_record_id`, `service_package_record_id`, `supplier_package_record_id`, `asset_package_record_id`, `ticket_package_record_id`, `returned_unit_package_record_id`, `replacement_unit_package_record_id`, `replacement_serial_number`, `charge_invoice_package_record_id`, `supplier_reference`, `reason`, `opened_at`, `closed_at`, `closed_reason`, `unit_due_at`, `unit_returned_at`, `return_by`, `return_address`, `warranty_outcome`, `warranty_decided_at`, `warranty_decided_by_package_record_id`, `denial_reason`, `outbound_carrier`, `outbound_tracking_number`, `outbound_shipped_at`, `inbound_carrier`, `inbound_tracking_number`, `inbound_received_at`, `replacement_received_at`, `creator_package_record_id` |
| `return_events` | `rma_events` | `return_package_record_id`, `kind`, `previous_state`, `state`, `occurred_at`, `recorded_at`, `person_package_record_id`, `carrier`, `tracking_number`, `note`, `details`, `documents` |
| `staging_lines` | `project_staging_lines` | `project_package_record_id`, `work_item_package_record_id`, `kind`, `state`, `service_package_record_id`, `unit_package_record_id`, `location_package_record_id`, `asset_package_record_id`, `description`, `quantity`, `rate_minor`, `currency_code`, `billing_destination`, `billing_entry_package_record_id`, `material_package_record_id`, `reserved_at`, `reserved_by_package_record_id`, `staged_at`, `staged_by_package_record_id`, `installed_at`, `installed_by_package_record_id`, `released_at`, `released_by_package_record_id`, `creator_package_record_id` |
| `staging_containers` | `staging_containers` | `project_package_record_id`, `work_item_package_record_id`, `sequence`, `name`, `state`, `location_package_record_id`, `location_note`, `notes`, `sealed_at`, `sealed_by_package_record_id`, `deleted_at`, `deleted_by_package_record_id`, `creator_package_record_id` |
| `staging_container_items` | `staging_container_members` | `container_package_record_id`, `line_package_record_id`, `quantity`, `person_package_record_id` |
| `purchase_orders` | `purchase_orders` | `number`, `supplier_package_record_id`, `state`, `ordered_at`, `expected_at`, `location_package_record_id`, `drop_ship`, `drop_ship_organization_package_record_id`, `drop_ship_address`, `currency_code`, `notes`, `creator_package_record_id` |
| `purchase_order_lines` | `purchase_order_lines` | `purchase_order_package_record_id`, `service_package_record_id`, `quantity_ordered`, `quantity_received`, `unit_cost_minor`, `currency_code`, `supplier_sku`, `sales_order_line_package_record_id` |
| `purchase_order_costs` | `po_landed_costs` | `purchase_order_package_record_id`, `kind`, `amount_minor`, `currency_code`, `allocation`, `description`, `applied`, `applied_at` |
| `supplier_bills` | `vendor_bills` | `supplier_package_record_id`, `purchase_order_package_record_id`, `number`, `billed_at`, `due_at`, `currency_code`, `state`, `total_minor`, `paid_at`, `notes`, `creator_package_record_id` |
| `supplier_bill_lines` | `vendor_bill_lines` | `bill_package_record_id`, `service_package_record_id`, `description`, `quantity`, `unit_cost_minor`, `amount_minor` |
| `sales_orders` | `sales_orders` | `number`, `organization_package_record_id`, `quote_package_record_id`, `state`, `ordered_at`, `expected_ship_at`, `ship_to`, `currency_code`, `purchase_order_number`, `invoice_mode`, `allocation_mode`, `notes`, `creator_package_record_id` |
| `sales_order_lines` | `sales_order_lines` | `sales_order_package_record_id`, `parent_package_record_id`, `service_package_record_id`, `quantity_ordered`, `quantity_fulfilled`, `quantity_invoiced`, `quantity_reserved`, `unit_price_minor`, `cost_minor`, `tax_rate_package_record_id`, `fulfillment`, `location_package_record_id` |
| `ticket_materials` | `ticket_materials` | `ticket_package_record_id`, `organization_package_record_id`, `service_package_record_id`, `quantity`, `rate_minor`, `currency_code`, `description`, `billing_mode`, `contract_package_record_id`, `quote_item_package_record_id`, `billed`, `invoice_package_record_id`, `billed_at` |
| `project_materials` | `project_materials` | `project_package_record_id`, `organization_package_record_id`, `service_package_record_id`, `quantity`, `rate_minor`, `currency_code`, `description`, `billing_destination`, `billing_entry_package_record_id`, `quote_item_package_record_id`, `billed`, `invoice_package_record_id`, `billed_at` |
| `invoice_layouts` | `invoice_templates` | `name`, `revision`, `default`, `layout` |
| `invoice_layout_assignments` | `invoice_template_assignments` | `scope`, `organization_package_record_id`, `source`, `standard_layout_code`, `layout_package_record_id`, `creator_package_record_id` |
| `invoice_layout_sections` | `template_sections` | `layout_package_record_id`, `kind`, `name`, `rows`, `columns`, `position` |
| `invoice_layout_blocks` | `layout_blocks` | `section_package_record_id`, `kind`, `content`, `column`, `row`, `column_span`, `row_span`, `styles` |
| `invoice_layout_rules` | `conditional_display_rules` | `layout_package_record_id`, `condition`, `action`, `target`, `format` |
| `quote_layouts` | `quote_document_templates` | `name`, `revision`, `default`, `layout` |
| `quote_layout_assignments` | `quote_document_template_assignments` | `scope`, `organization_package_record_id`, `source`, `standard_layout_code`, `layout_package_record_id`, `creator_package_record_id` |

Fields 2.8 added to earlier entities:

| Entity | AMP fields |
| --- | --- |
| `services` | `item_kind`, `vendor_name`, `manufacturer`, `product_category`, `barcode`, `is_license`, `license_term`, `license_billing_cadence` |
| `invoices` | `layout_package_record_id` |
| `invoice_charges` | `sales_order_line_package_record_id` |
| `quotes` | `layout_package_record_id`, `standard_layout_code` |
| `quote_items` | `image_document_package_record_id`, `image_file_package_record_id`, `image_hidden` |
| `billing_profiles` | `layout_package_record_id`, `standard_layout_code` |

A product is a `services` record whose `item_kind` is `product`. A package without that
field carries services only.

`inventory_movements` is the stock ledger. A consumer restores it as history and never
adjusts a level because of it. `source_kind` says what caused a movement, and at most one
of the references that follow it is set, the one that belongs to that kind
(`AMP_SOURCE_REFERENCES`): `purchase_order`, `sales_order`, `transfer`, `rma` (a return),
`ticket_material`, `project_material`, `contract` or `manual` (a stock count, or nothing for
an adjustment made by hand). The validator refuses any other combination. A kind with no
reference names a record the package does not carry, such as a check-out or a loan, or one
that was deleted at the source: deleting a material leaves its movements in the ledger.
`occurred_at` is when the stock moved. A quantity of zero is valid: a landed cost is one.

A movement and a `return_events` record are never changed after they are written, so none
of their references is deferred. The two documents of a return event, `details` and
`documents`, hold package references instead of identities.

Money is in minor units of the `currency_code` beside it, except `supplier_bill_lines` and
`sales_order_lines`, which inherit the currency of their bill and order. `kit_price_minor` and
`sales_order_lines.cost_minor` are plain integers in minor units: the product stores no
currency beside them.

A layout chosen for a client, a billing profile or a quote is either one of the tenant's own
(`layout_package_record_id`) or a built-in one (`standard_layout_code`), never both. A
built-in layout has another identity in every installation, so only its code travels. The
client's choice is in `organizations.extension_json.billing`, as
`invoice_layout_package_record_id` or `standard_invoice_layout_code`. Pictures inside
`invoice_layouts.layout` and `quote_layouts.layout` travel as `amp://` content links.

`assets.extension_json` carries what an asset came from: `supplier_package_record_id`,
`service_package_record_id` (the product it is one of) and `inventory_unit_package_record_id`.

### Buckets, prepaid blocks, usage, discounts and special tax (AMP 2.9)

A tenant-owner export carries these, and a full transfer or a tenant import restores them.
Ordinary partial imports report them as carried, not applied.

| Entity | Native table | AMP fields |
| --- | --- | --- |
| `contract_buckets` | `contract_line_buckets` | `contract_line_package_record_id`, `calendar_package_record_id`, `name`, `total_minutes`, `overage_rate`, `rollover`, `period`, `after_hours_multiplier`, `covers_all_services` |
| `contract_bucket_services` | `contract_line_bucket_services` | `bucket_package_record_id`, `service_package_record_id`, `contract_line_package_record_id`, `burn_multiplier` |
| `prepaid_block_terms` | `contract_line_prepaid_blocks` | `contract_line_package_record_id`, `sold_as_service_package_record_id`, `block_minutes`, `price_minor`, `price_provenance` (2.20), `expiry_months`, `replenish_when_empty`, `replenish_at_percent`, `replenish_on_expiry`, `replenish_on_renewal`, `replenishment_tier`, `issue_mode`, `rollover_periods` |
| `prepaid_block_issuances` | `contract_line_block_issuances` | `contract_line_package_record_id`, `client_contract_package_record_id`, `organization_package_record_id`, `source_block_package_record_id`, `block_package_record_id`, `invoice_package_record_id`, `charge_package_record_id`, `trigger_kind`, `due_on`, `state`, `block_minutes`, `price_minor`, `currency_code`, `cancel_reason` |
| `contract_service_defaults` | `contract_line_service_defaults` | `contract_line_package_record_id`, `service_package_record_id`, `line_kind`, `tax_behavior`, `details` |
| `unit_pricing_revisions` | `contract_line_unit_pricing_revisions` | `contract_line_package_record_id`, `service_package_record_id`, `configuration_package_record_id`, `quantity`, `rate_minor`, `price_policy`, `revision`, `effective_from`, `mid_period_from`, `creator_package_record_id`, `creator_name`, `editor_package_record_id`, `editor_name` |
| `assignment_unit_pricing_revisions` | `contract_assignment_unit_pricing_revisions` | `client_contract_package_record_id`, `contract_line_package_record_id`, `service_package_record_id`, `configuration_package_record_id`, `quantity`, `rate_minor`, `price_policy`, `revision`, `effective_from`, `mid_period_from`, `creator_package_record_id`, `creator_name`, `editor_package_record_id`, `editor_name` |
| `unit_pricing_revision_history` | `contract_line_unit_pricing_revision_history` | `revision_package_record_id`, `assignment_revision_package_record_id`, `contract_line_package_record_id`, `client_contract_package_record_id`, `service_package_record_id`, `configuration_package_record_id`, `quantity`, `rate_minor`, `price_policy`, `revision`, `effective_from`, `mid_period_from`, `superseded_by_package_record_id`, `superseded_by_name`, `recorded_by_package_record_id`, `recorded_by_name`, `original_creator_package_record_id`, `original_creator_name`, `original_created_at`, `original_editor_package_record_id`, `original_editor_name`, `original_edited_at` |
| `unit_adjustments` | `contract_recurring_unit_adjustments` | `contract_line_package_record_id`, `service_package_record_id`, `configuration_package_record_id`, `contract_package_record_id`, `client_contract_package_record_id`, `organization_package_record_id`, `revision_package_record_id`, `assignment_revision_package_record_id`, `revision`, `currency_code`, `period_start`, `period_end`, `mid_period_from`, `previous_quantity`, `new_quantity`, `quantity_change`, `rate_minor`, `covered_days`, `full_period_days`, `amount_minor`, `price_policy`, `reason`, `state`, `settled_invoice_package_record_id`, `settled_charge_package_record_id`, `settled_at`, `creator_package_record_id`, `creator_name`, `editor_package_record_id`, `editor_name` |
| `unit_adjustment_segments` | `contract_recurring_unit_adjustment_segments` | `contract_line_package_record_id`, `service_package_record_id`, `configuration_package_record_id`, `contract_package_record_id`, `client_contract_package_record_id`, `organization_package_record_id`, `revision_package_record_id`, `assignment_revision_package_record_id`, `revision`, `currency_code`, `period_start`, `period_end`, `mid_period_from`, `segment_ends_on`, `segment_key`, `previous_quantity`, `new_quantity`, `quantity_change`, `rate_minor`, `covered_days`, `full_period_days`, `amount_minor`, `price_policy`, `reason`, `state`, `settled_invoice_package_record_id`, `settled_charge_package_record_id`, `settled_at`, `creator_package_record_id`, `creator_name`, `editor_package_record_id`, `editor_name` |
| `service_rate_tiers` | `service_rate_tiers` | `service_package_record_id`, `from_quantity`, `to_quantity`, `rate` |
| `usage_period_totals` | `usage_period_totals` | `organization_package_record_id`, `contract_line_package_record_id`, `service_package_record_id`, `configuration_package_record_id`, `period_start`, `period_end`, `quantity`, `revision`, `state`, `invoice_package_record_id`, `charge_package_record_id`, `consumed_at`, `creator_package_record_id`, `creator_name` |
| `usage_measurement_revisions` | `usage_measurement_revisions` | `configuration_package_record_id`, `effective_from`, `measurement`, `pricing` |
| `bucket_usage` | `bucket_usage` | `bucket_package_record_id`, `contract_line_package_record_id`, `organization_package_record_id`, `service_package_record_id`, `period_start`, `period_end`, `minutes_used`, `overage_minutes`, `rolled_over_minutes` |
| `discounts` | `discounts` | `name`, `kind`, `value`, `starts_at`, `ends_at`, `active`, `scope`, `service_package_record_id`, `charge_package_record_id`, `priority` |
| `contract_line_discounts` | `contract_line_discounts` | `discount_package_record_id`, `contract_line_package_record_id`, `organization_package_record_id`, `client_contract_package_record_id` |
| `contract_discount_assignments` | `contract_discount_assignments` | `discount_package_record_id`, `client_contract_package_record_id` |
| `tax_holidays` | `tax_holidays` | `rate_package_record_id`, `starts_on`, `ends_on`, `description` |
| `tax_thresholds` | `tax_rate_thresholds` | `rate_package_record_id`, `from_amount`, `to_amount`, `rate` |
| `tax_composites` | `composite_tax_mappings` | `composite_package_record_id`, `component_package_record_id`, `sequence` |
| `external_tax_imports` | `external_tax_imports` | `invoice_package_record_id`, `adapter`, `external_reference`, `imported_at`, `person_package_record_id`, `state`, `internal_tax_minor`, `external_tax_minor`, `difference_minor`, `details` |
| `billing_profile_contacts` | `billing_profile_contacts` | `billing_profile_package_record_id`, `contact_package_record_id`, `manager`, `view_tickets`, `creator_package_record_id` |
| `portal_billing_profile_access` | `client_portal_user_billing_profiles` | `person_package_record_id`, `billing_profile_package_record_id`, `creator_package_record_id` |

Fields 2.9 added to earlier entities:

| Entity | AMP fields |
| --- | --- |
| `hour_blocks` | `issuance_package_record_id`, `replenishment_bucket_usage_package_record_id` |
| `invoice_charge_details` | `effective_pricing` |
| `invoice_charges` | `adjustment_discount_package_record_id`, `adjustment_discount_assignment_package_record_id`, `adjustment_pricing_revision_package_record_id`, `adjustment_assignment_revision_package_record_id`, `adjustment_segment_package_record_id`, `adjustment_reference` |
| `invoices` | `custom_field_values` |

Quantities, rates and multipliers the product keeps with decimals travel as decimal text:
`overage_rate`, `after_hours_multiplier`, `burn_multiplier`, the minutes of `bucket_usage`,
`service_rate_tiers.rate` and `discounts.value`. Other money is in minor units. A record without a
currency of its own has the one of its contract or invoice.

`bucket_usage` holds the numbers of the source, also when its time and usage entries add up to
something else. A consumer restores them and never calculates them again on import.

An author (`creator`, `editor`, `superseded_by`, `recorded_by`, `original_creator`,
`original_editor`) is a reference to a person, or else the `_name` the row had, such as `system`.
A deleted user leaves an id that names nobody; it travels in the `_name` field.

A revision of units is of one of two types, for every client of a contract
(`unit_pricing_revisions`) or for one client's assignment (`assignment_unit_pricing_revisions`).
Records that point at one have a reference for each type, and at most one is set. None is set when
the revision was deleted at the source: what the change came to is money, and stays.

`invoice_charges.adjustment_source_id` of the product becomes the reference of the type it names,
or `adjustment_reference` for the free text of a manual adjustment. The link of a charge to a
deleted discount or revision is left out.

`effective_pricing`, `usage_measurement_revisions.pricing`, `contract_service_defaults.details`,
`external_tax_imports.details` and `invoices.custom_field_values` hold package references instead
of identities. Identifiers another system issued travel as they are. The ids of webhook deliveries
and of the rate tiers a price was copied from are cleared.

A prepaid block and its purchase name each other. The block's `issuance_package_record_id` is
resolved when the block is written; the purchase's `block_package_record_id` and
`source_block_package_record_id` are deferred.

The product also keeps request keys of quantity changes and usage totals, and the alert that asked
for a purchase. They are state of the source installation and stay there.

### Record details, tags and custom fields (AMP 2.10)

A tenant-owner export carries these, and a full transfer or a tenant import restores them. The
co-managed export has none of them. Ordinary partial imports report them as carried, not applied.

| Entity | Native table | AMP fields |
| --- | --- | --- |
| `tags` | `tag_definitions` | `name`, `kind`, `background_color`, `text_color`, `board_package_record_id` |
| `tag_links` | `tag_mappings` | `tag_package_record_id`, `target_type`, `target_id`, `person_package_record_id` |
| `tag_display_rules` | `tag_display_rules` | `kind`, `audience`, `tag_package_record_id`, `position`, `person_package_record_id` |
| `tag_references` | `tag_references` | `tag_package_record_id`, `target_type`, `target_id` |
| `invoice_custom_fields` | `custom_fields` | `name`, `kind`, `default_value` |
| `attribute_definitions` | `attribute_definitions` | `name`, `description`, `kind` |

Fields 2.10 added to the core entities:

| Entity | AMP fields |
| --- | --- |
| `organizations` | `notes`, `notes_document_package_record_id`, `account_manager_package_record_id`, `kind`, `lifecycle`, `client_since`, `timezone`, `asset_prefix`, `policy_package_record_id`, `merged_into_package_record_id`, `merged_at` |
| `locations` | `notes`, `address_line3`, `fax`, `fax_extension`, `phone_extension`, `shipping` |
| `contacts` | `notes`, `notes_document_package_record_id`, `manager_package_record_id`, `approver`, `work_arrangement`, `kind`, `client_admin`, `email_kind`, `email_label_package_record_id` |
| `tickets` | `due_at`, `team_package_record_id`, `opener_package_record_id`, `closer_package_record_id`, `subcategory_package_record_id`, `severity_package_record_id`, `urgency_package_record_id`, `impact_package_record_id`, `itil_impact`, `itil_urgency`, `itil_priority_level`, `escalated`, `escalated_at`, `escalator_package_record_id`, `escalation_level`, `response_state`, `state_changed_at`, `url`, `source`, `origin`, `policy_package_record_id`, `sla_started_at`, `sla_response_due_at`, `sla_response_at`, `sla_response_met`, `sla_resolution_due_at`, `sla_resolution_at`, `sla_resolution_met`, `sla_paused_at`, `sla_total_pause_minutes` |
| `ticket_comments` | `resolution`, `automatic` |
| `assets` | `purchase_cost_minor`, `purchase_cost_currency`, `order_number`, `ownership`, `last_audited_at`, `audit_result`, `requestable`, `location_text` |

Fields 2.10 added to workspace and billing entities:

| Entity | AMP fields |
| --- | --- |
| `people` | `manager_package_record_id`, `phone_extension`, `date_of_birth`, `rate` |
| `work_boards` | `default`, `inactive`, `position`, `default_assignee_package_record_id`, `default_team_package_record_id`, `default_priority_package_record_id`, `manager_package_record_id`, `policy_package_record_id`, `priority_model`, `category_model`, `client_visible`, `pinned`, `list_view`, `live_timer`, `reply_reopens`, `reply_reopen_hours`, `reply_reopen_state_package_record_id`, `reply_acknowledgements_ignored`, `shows_contact`, `shows_priority`, `shows_severity`, `shows_urgency`, `shows_impact`, `shows_category`, `shows_subcategory`, `shows_assignee`, `shows_state`, `shows_due_date` |
| `work_statuses` | `icon`, `color`, `default`, `client_selectable` |
| `work_priorities` | `itil_level`, `itil_standard` |
| `work_categories` | `itil_standard`, `standard_name` |
| `service_policies` | `itil_standard` |
| `projects` | `number`, `contact_package_record_id`, `inactive`, `client_view` |
| `project_phases` | `completed_at` |
| `work_items` | `starts_at`, `team_package_record_id`, `kind`, `rich_description` |
| `time_sheets` | `approver_package_record_id`, `reversal_reason` (2.19), `reversed_at` (2.19), `reversed_by_package_record_id` (2.19) |
| `calendar_entries` | `all_day` |
| `interactions` | `duration_minutes`, `state_package_record_id`, `labels` |
| `appointments` | `approver_package_record_id`, `approved_at`, `decline_reason`, `requester_phone`, `preferred_person_package_record_id`, `company_name` |
| `documents` | `locale` |
| `knowledge_articles` | `category_package_record_id`, `reviewer_package_record_id`, `reviewed_at`, `publisher_package_record_id`, `helpful_count`, `not_helpful_count`, `view_count` |
| `knowledge_reviewers` | `assigner_package_record_id` |
| `workflow_definitions` | `concurrency_limit`, `pauses_on_failure`, `failure_rate_threshold`, `failure_rate_minimum_runs`, `retention` |
| `workflow_task_types` | `default_priority`, `default_due_days` |
| `teams` | `description` |
| `ticket_checklists` | `completed_at`, `completed_by_package_record_id`, `required`, `template_package_record_id`, `origin` |
| `service_targets` | `escalation_1_percent`, `escalation_2_percent`, `escalation_3_percent` |
| `time_change_requests` | `handler_package_record_id` |
| `availability` | `service_package_record_id`, `open_without_contract`, `daily_limit`, `advance_days`, `notice_hours`, `configuration` |
| `document_links` | `entity_logo`, `entity_logo_variant` |
| `interaction_kinds` | `color`, `position`, `request` |
| `service_types` | `position` |
| `workspaces` | `settings`, `ticket_display` |
| `checklist_templates` | `organization_package_record_id` |
| `checklist_rules` | `organizations`, `subcategory_package_record_id`, `applies_when`, `applies_when_version`, `ticket_origins`, `keywords`, `keyword_target`, `keyword_mode`, `from_service_request` |
| `time_rules` | `start_month`, `start_day_of_month`, `end_month`, `end_day_of_month` |
| `asset_network_devices` | `power_draw_watts` |
| `asset_printers` | `paper_types`, `monthly_duty_cycle` |
| `asset_maintenance_rules` | `archived_at` |
| `asset_maintenance_occurrences` | `closer_package_record_id` |
| `billing_profiles` | `no_invoice_copies` |

`tag_links.target_type` and `target_id` name the record a tag is on, like those of `document_links`:
an organization, contact, ticket, project, work item, workflow form, document or knowledge article.
`tag_references` name a setting that uses the tag in the same way: a tag display rule or a checklist
rule. A link to a deleted record is left out. One to a record that is not in the package is left out and declared.

The custom fields of a ticket and the properties of a client are rows of `custom_field_values`, one
per name, with the value as JSON. A ticket's description and source category, and a client's phone
number, have fields of their own and are not repeated there. `attribute_definitions` is identified by
its name, as `tax_regions` is by its code.

`projects.number` is the project number people see. A consumer that finds it taken gives the restored
project the next free one and reports both.

The `sla_*` fields are the service level clock of a ticket, with `policy_package_record_id` for the policy.
A consumer must not let an unfinished clock run because of an import: it restores the clock paused, from
the time in `sla_paused_at` when the ticket was paused at the source.

`work_categories.standard_name` names the ITIL category of the product a category is a copy of. Its id
differs per installation.

`workspaces.settings` and `workspaces.ticket_display` hold how the workspace looks and works: time
zone, languages, branding, portal and ticket display settings. Sign-in rules, connections, setup answers
and consent to analytics are not among them. `checklist_rules.applies_when` may hold the condition on a
service request, which AMP has no entity for; that condition is declared.

JSON fields hold package references instead of identities.

### Contract templates and line presets (AMP 2.11)

A tenant-owner export carries these, and a full transfer or a tenant import restores them. The
co-managed export has none of them. Ordinary partial imports report them as carried, not applied.

| Entity | Native table | AMP fields |
| --- | --- | --- |
| `contract_templates` | `contract_templates` | `name`, `description`, `billing_frequency`, `state`, `currency_code`, `guidance` |
| `contract_template_lines` | `contract_template_lines` | `template_package_record_id`, `category_package_record_id`, `shared_line_package_record_id`, `name`, `description`, `billing_frequency`, `line_kind`, `active`, `overtime_enabled`, `overtime_rate`, `overtime_threshold_hours`, `after_hours_enabled`, `after_hours_multiplier`, `minimum_billable_time`, `round_up_to_nearest`, `position`, `custom_rate`, `billing_timing`, `cadence_owner`, `invoice_line_description`, `invoice_line_subtitle` |
| `contract_template_line_terms` | `contract_template_line_terms` | `template_line_package_record_id`, `billing_frequency`, `overtime_enabled`, `overtime_rate`, `overtime_threshold_hours`, `after_hours_enabled`, `after_hours_multiplier`, `minimum_billable_time`, `round_up_to_nearest`, `billing_timing` |
| `contract_template_line_services` | `contract_template_line_services` | `template_line_package_record_id`, `service_package_record_id`, `quantity`, `custom_rate`, `notes`, `position` |
| `contract_template_service_configs` | `contract_template_line_service_configuration` | `template_line_package_record_id`, `service_package_record_id`, `configuration_kind`, `custom_rate`, `quantity` |
| `contract_template_service_fixed_configs` | `contract_template_line_service_fixed_config` | `config_package_record_id`, `base_rate`, `pricing_basis` |
| `contract_template_service_hourly_configs` | `contract_template_line_service_hourly_config` | `config_package_record_id`, `minimum_billable_time`, `round_up_to_nearest`, `overtime_enabled`, `overtime_rate`, `overtime_threshold_hours`, `after_hours_enabled`, `after_hours_multiplier`, `hourly_rate` |
| `contract_template_service_usage_configs` | `contract_template_line_service_usage_config` | `config_package_record_id`, `unit_of_measure`, `unit_code`, `tiered`, `base_rate`, `minimum_usage` |
| `contract_template_service_bucket_configs` | `contract_template_line_service_bucket_config` | `config_package_record_id`, `total_minutes`, `period`, `overage_rate`, `rollover` |
| `contract_template_line_fixed_configs` | `contract_template_line_fixed_config` | `template_line_package_record_id`, `base_rate`, `prorated`, `billing_cycle_alignment` |
| `contract_template_buckets` | `contract_template_line_buckets` | `template_line_package_record_id`, `calendar_package_record_id`, `name`, `total_minutes`, `overage_rate`, `rollover`, `period`, `after_hours_multiplier`, `covers_all_services` |
| `contract_template_bucket_services` | `contract_template_line_bucket_services` | `bucket_package_record_id`, `service_package_record_id`, `template_line_package_record_id`, `burn_multiplier` |
| `contract_template_prepaid_blocks` | `contract_template_line_prepaid_blocks` | `template_line_package_record_id`, `sold_as_service_package_record_id`, `block_minutes`, `price_minor`, `price_provenance` (2.20), `expiry_months`, `replenish_when_empty`, `replenish_at_percent`, `replenish_on_expiry`, `replenish_on_renewal`, `replenishment_tier`, `issue_mode`, `rollover_periods` |
| `contract_template_service_defaults` | `contract_template_line_defaults` | `template_line_package_record_id`, `service_package_record_id`, `line_kind`, `tax_behavior`, `details` |
| `contract_template_legacy_services` | `contract_template_services` | `contract_line_package_record_id`, `service_package_record_id`, `quantity`, `notes`, `position` |
| `contract_template_price_schedules` | `contract_template_pricing_schedules` | `template_package_record_id`, `effective_date`, `ends_on`, `duration_value`, `duration_unit`, `custom_rate_minor`, `notes`, `creator_package_record_id`, `editor_package_record_id` |
| `contract_template_price_sets` | `contract_template_price_sets` | `template_package_record_id`, `currency_code`, `creator_package_record_id`, `editor_package_record_id` |
| `contract_template_prices` | `contract_template_prices` | `template_package_record_id`, `currency_code`, `template_line_package_record_id`, `slot_kind`, `service_package_record_id`, `bucket_package_record_id`, `rate_minor` |
| `contract_template_discount_copies` | `contract_template_discount_copies` | `client_contract_package_record_id`, `discount_key`, `discount_package_record_id` |
| `contract_line_presets` | `contract_line_presets` | `name`, `billing_frequency`, `category`, `line_kind`, `hourly_rate`, `minimum_billable_time`, `round_up_to_nearest`, `overtime_enabled`, `overtime_rate`, `overtime_threshold_hours`, `after_hours_enabled`, `after_hours_multiplier`, `cadence_owner`, `billing_timing` |
| `contract_line_preset_services` | `contract_line_preset_services` | `preset_package_record_id`, `service_package_record_id`, `quantity`, `custom_rate_minor`, `unit_of_measure`, `unit_code`, `pricing_basis`, `bucket_total_minutes`, `bucket_overage_rate_minor`, `bucket_rollover` |
| `contract_line_preset_fixed_configs` | `contract_line_preset_fixed_config` | `preset_package_record_id`, `base_rate`, `prorated`, `billing_cycle_alignment` |
| `contract_line_preset_prepaid_blocks` | `contract_line_preset_prepaid_blocks` | `preset_package_record_id`, `sold_as_service_package_record_id`, `block_minutes`, `price_minor`, `price_provenance` (2.20), `expiry_months`, `replenish_when_empty`, `replenish_at_percent`, `replenish_on_expiry`, `replenish_on_renewal`, `replenishment_tier`, `issue_mode`, `rollover_periods` |

2.11 also adds `client_contracts.template_package_record_id`, the template a contract was made from.
The link of a contract whose template was deleted is left out.

2.11 also adds `tax_unresolved` to `quote_items`. It marks a taxable row whose tax could not be resolved. Keep it, because invoice conversion recomputes that row's tax instead of trusting the stored figure.

Rates, multipliers and amounts the template keeps with decimals travel as decimal text, in the unit
of the native column. Fields that end in `_minor` are in minor units. A template line has the
currency of its template, and a price in a price set the one it names. A preset names no currency,
so neither do its amounts: they are in the currency of the contract it is used for.

`contract_template_lines.shared_line_package_record_id` is the contract line that was made together
with the template line. The product knows that the two belong together only because they have one
identity, so a consumer gives them one again.

A price set holds the amounts of a template in one more currency. `slot_kind` says which amount a
`contract_template_prices` row stands for: `line_base_rate`, `line_overtime_rate`, `member_rate`,
`member_overtime_rate`, `bucket_overage_rate` or `legacy_bucket_overage_rate`, of the line, service or
bucket the row names. The product finds the amount by a key made of these identities. The key does not
travel; a consumer makes it again. A price that does not agree with its own key at the source is
left out and declared. A price of a deleted service or bucket is left out without a statement.

`contract_templates.guidance` holds what the contract wizard shows and proposes, with package
references instead of identities. A default discount in it can be for a line or a service that was
deleted. It then names the identity `00000000-0000-0000-0000-000000000000`, which no record has:
without a value the discount would look like one that was never filled in.

`contract_template_discount_copies` says which discount of a contract was made from which default
discount, by the `template_discount_key` the guidance gives it. Without it, the product would give the contract
the same discount a second time.

### Marketplace pricing (AMP 2.12)

A tenant-owner export of an Enterprise workspace carries these, and a full transfer or a tenant import
restores them. The co-managed export has none of them. An installation may not have these record types at
all (`AMP_OPTIONAL_DOMAIN_TABLES`). It then restores everything else and says how many of these records it
left in the package. Ordinary partial imports report them as carried, not applied.

| Entity | Native table | AMP fields |
| --- | --- | --- |
| `marketplace_supplier_offers` | `marketplace_supplier_offers` | `key`, `name`, `supplier_package_record_id`, `service_package_record_id`, `account_scope`, `namespace`, `vendor_sku`, `billing_term`, `commitment_term`, `unit`, `currency_code`, `state`, `cost_authority`, `resolver_package_record_id`, `resolver_name`, `resolved_at`, `resolution_note`, `replayed_at`, `metadata` |
| `marketplace_offer_costs` | `marketplace_offer_costs` | `offer_package_record_id`, `source_kind`, `finality`, `entry_kind`, `unit`, `currency_code`, `unit_cost`, `quantity_text`, `total_amount`, `effective_start`, `effective_end`, `effective_date_basis`, `observed_at`, `statement_period_start`, `statement_period_end`, `obligation_key`, `evidence_ref`, `source_revision`, `content_fingerprint`, `attributor_package_record_id`, `attributor_name`, `attribution_note`, `state`, `superseding_cost_package_record_id`, `metadata` |
| `marketplace_pricing_policies` | `marketplace_pricing_policies` | `key`, `name`, `description`, `state`, `author_package_record_id`, `author_name`, `metadata` |
| `marketplace_pricing_policy_versions` | `marketplace_pricing_policy_versions` | `policy_package_record_id`, `version_number`, `pricing_mode`, `rate`, `fixed_unit_price`, `fixed_unit_rate_minor`, `currency_code`, `unit`, `cost_authority`, `repricing_timing`, `auto_apply`, `effective_start`, `effective_end`, `author_package_record_id`, `author_name`, `metadata` |
| `marketplace_pricing_assignments` | `marketplace_pricing_policy_assignments` | `scope`, `service_package_record_id`, `client_contract_package_record_id`, `contract_line_package_record_id`, `configuration_package_record_id`, `override_mode`, `policy_package_record_id`, `fixed_unit_price`, `fixed_unit_rate_minor`, `fixed_currency_code`, `fixed_unit`, `offer_package_record_id`, `offer_link`, `cost_authority`, `repricing_timing`, `effective_start`, `effective_end`, `state`, `assigner_package_record_id`, `assigner_name`, `note`, `metadata` |
| `marketplace_pricing_decisions` | `marketplace_pricing_decisions` | `fingerprint`, `scope`, `service_package_record_id`, `client_contract_package_record_id`, `contract_line_package_record_id`, `configuration_package_record_id`, `assignment_package_record_id`, `policy_package_record_id`, `policy_version_package_record_id`, `policy_version_number`, `precedence_source`, `pricing_mode`, `rate`, `repricing_timing`, `effective_date`, `evaluated_at`, `offer_package_record_id`, `cost_package_record_id`, `cost_source_kind`, `cost_finality`, `cost_evidence_ref`, `cost_content_fingerprint`, `cost_effective_start`, `cost_observed_at`, `unit_cost`, `unit`, `currency_code`, `computed_unit_price`, `sell_unit_rate_minor`, `currency_fraction_digits`, `payload` |
| `marketplace_pricing_publications` | `marketplace_pricing_publications` | `fingerprint`, `decision_package_record_id`, `decision_fingerprint`, `scope`, `target_kind`, `service_package_record_id`, `client_contract_package_record_id`, `contract_line_package_record_id`, `configuration_package_record_id`, `assignment_package_record_id`, `policy_package_record_id`, `policy_version_package_record_id`, `policy_version_number`, `authorization_mode`, `authorizer_package_record_id`, `authorizer_name`, `preview_token`, `effective_date`, `currency_code`, `sell_unit_rate_minor`, `preserved_quantity`, `price_policy`, `service_price_package_record_id`, `default_rate_updated`, `pricing_revision_package_record_id`, `revision_version`, `state`, `impact`, `metadata`, `published_at` |
| `marketplace_quantity_links` | `marketplace_contract_item_bindings` | `client_contract_package_record_id`, `contract_line_package_record_id`, `service_package_record_id`, `configuration_package_record_id`, `offer_package_record_id`, `offer_link`, `subscription_link`, `cost_authority`, `quantity_authority`, `measure`, `unit`, `stale_after_ms`, `effective_start`, `effective_end`, `state`, `binder_package_record_id`, `binder_name`, `note`, `metadata` |
| `marketplace_pricing_review_issues` | `marketplace_pricing_review_issues` | `fingerprint`, `code`, `state`, `scope`, `service_package_record_id`, `client_contract_package_record_id`, `contract_line_package_record_id`, `configuration_package_record_id`, `assignment_package_record_id`, `policy_package_record_id`, `policy_version_package_record_id`, `decision_package_record_id`, `offer_package_record_id`, `cost_package_record_id`, `effective_date`, `currency_code`, `conflict_kind`, `conflicting_price_book_package_record_id`, `conflicting_service_price_package_record_id`, `conflicting_pricing_revision_package_record_id`, `conflicting_policy_version_package_record_id`, `conflicting_assignment_package_record_id`, `conflicting_client_contract_package_record_id`, `conflicting_contract_package_record_id`, `conflicting_offer_package_record_id`, `conflicting_cost_package_record_id`, `conflicting_invoice_package_record_id`, `conflict_reference`, `summary`, `guidance`, `details`, `occurrence_count`, `first_detected_at`, `last_detected_at`, `resolved_at`, `resolver_package_record_id`, `resolver_name`, `resolution_note` |
| `marketplace_reconciliation_issues` | `marketplace_reconciliation_issues` | `fingerprint`, `quantity_link_package_record_id`, `organization_package_record_id`, `client_contract_package_record_id`, `contract_line_package_record_id`, `service_package_record_id`, `configuration_package_record_id`, `offer_package_record_id`, `provider_key`, `period_start`, `period_end`, `measure`, `unit`, `code`, `severity`, `scope`, `summary`, `details`, `evidence_refs`, `provenance`, `last_good_evidence`, `affects_quantity`, `affects_charge`, `blocks_billing`, `state`, `first_occurred_at`, `opened_at`, `last_occurred_at`, `occurrence_count`, `reopen_count`, `resolved_at`, `resolver_package_record_id`, `resolver_name`, `resolution_kind`, `resolution_reason` |
| `marketplace_reconciliation_issue_events` | `marketplace_reconciliation_issue_history` | `issue_package_record_id`, `position`, `kind`, `from_state`, `to_state`, `opens`, `actor_package_record_id`, `actor_name`, `reason`, `resolution_kind`, `evidence_refs`, `details`, `occurred_at` |
| `marketplace_invoice_evidence` | `marketplace_invoice_evidence_snapshots` | `invoice_package_record_id`, `organization_package_record_id`, `invoice_number`, `invoice_state`, `state`, `currency_code`, `currency_fraction_digits`, `billing_period_start`, `billing_period_end`, `subtotal_minor`, `tax_minor`, `total_minor`, `version_token`, `source_version`, `policy_version`, `draft_state_version`, `contract_revision_version`, `quantity_links`, `segment_count`, `captured_at`, `capturer_package_record_id`, `capturer_name`, `finalized_at`, `finalizer_package_record_id`, `finalizer_name` |
| `marketplace_invoice_evidence_segments` | `marketplace_invoice_evidence_snapshot_segments` | `evidence_package_record_id`, `invoice_package_record_id`, `position`, `kind`, `starts_on`, `ends_on`, `quantity_text`, `prior_quantity`, `quantity_delta`, `service_package_record_id`, `product_name`, `product_sku`, `unit`, `description`, `organization_package_record_id`, `client_contract_package_record_id`, `contract_line_package_record_id`, `configuration_package_record_id`, `quantity_link_package_record_id`, `quantity_authority`, `measure`, `charge_package_record_id`, `detail_package_record_id`, `adjustment_package_record_id`, `adjustment_segment_package_record_id`, `sell_currency_code`, `sell_unit_rate_minor`, `sell_unit_rate`, `net_minor`, `tax_minor`, `pricing_mode`, `precedence_source`, `policy_package_record_id`, `policy_version_package_record_id`, `policy_version_number`, `rate`, `repricing_timing`, `decision_package_record_id`, `publication_package_record_id`, `pricing_revision_package_record_id`, `assignment_revision_package_record_id`, `revision_version`, `segment_key`, `evidence_refs`, `offer_package_record_id`, `cost_package_record_id`, `cost_source_kind`, `cost_finality`, `cost_currency_code`, `cost_unit_rate`, `cost_total_amount`, `cost_effective_start`, `cost_observed_at`, `margin_minor`, `margin_rate`, `margin_status`, `prorated`, `covered_days`, `period_days`, `proration_factor`, `proration_basis` |
| `marketplace_renewal_rules` | `marketplace_renewal_window_rules` | `scope`, `offer_package_record_id`, `service_package_record_id`, `lead_days`, `timezone`, `trigger_time`, `state`, `name`, `description`, `metadata` |

Prices, costs, rates and quantities with decimals travel as decimal text, exactly as they were. Fields that
end in `_minor` are in minor units of the currency the row or its parent names. Version tokens and the
fingerprints of calculations, published prices and issues are hashes the source made. A consumer keeps them as text and
does not compute them again.

The fingerprint of a cost is no hash. It is plain text the product composes from the offer, the currency, the
price, the dates and, for a typed-in cost, who entered it. The product recognizes a cost by it when the same price
list is applied again. Such texts are the `key` of an offer, `evidence_ref` and `content_fingerprint` of a cost, and
`cost_evidence_ref` and `cost_content_fingerprint` of a calculation. An id in them that belongs to an offer, a
supplier or a person travels as its package id (`marketplace_supplier_offers:<id>`). A consumer puts its own id
there, and keeps the bare id when the record did not come across.

What a connected provider reported is not in the package: its offers, their costs, its subscriptions and the
quantities it counted. It comes back when the provider is connected again. `marketplace_supplier_offers`
and `marketplace_offer_costs` hold only what was typed in or came from a file.

`offer_link` and `subscription_link` name an object of a provider that a rule needs. Each is a JSON object
with `provider_key`, `account_scope`, `namespace`, `family`, `external_id` and `display_name`, and for an
offer also `vendor_sku`. These are the names the provider uses. The object holds no identity of the source
workspace, no setting of the connection and nothing about its credentials. A consumer must not switch on a rule with
such a link before it has found the object: a quantity link without its costs holds charges back from invoices.

`"implied": true` in an `offer_link` says that the rule itself names no such offer. It calculates from the one its product
is linked to, and needs no offer set on it once the product is linked again. An `offer_link` stands in place of
`offer_package_record_id`. It stands beside it only when the offer is in the package but its costs are the provider's.

History that only mentions such an offer, subscription or cost, such as a closed issue or a line of invoice
evidence, travels with that field empty. What the record says about it in words and numbers stays, for
example `cost_unit_rate`, `cost_source_kind` and `evidence_refs`. The same goes for a line of invoice
evidence whose service, client, contract or quantity link is gone.

`marketplace_pricing_review_issues.conflict_kind` says what was in the way. Of the `conflicting_*` references
at most one is set. `conflict_reference` holds the value when it is a day or a plain word and not a record.
Only closed issues and the evidence of finalized invoices are in a package.

### Audit log (AMP 2.13)

A tenant-owner export carries the audit log of recorded changes. The co-managed export has none of it.

| `audit_entries` field | Meaning |
| --- | --- |
| `occurred_at` | When it happened, to the microsecond |
| `operation` | What was done, as the source wrote it, for example `invoice_finalized` |
| `record_type`, `record_source_id` | The kind of record and its id, as the source stored them. Always kept, also when the record is gone |
| `record_entity`, `record_package_record_id` | The AMP table of that kind of record, when there is one, and the record itself, when it is in the package |
| `actor_source_id`, `actor_name`, `actor_package_record_id` | The user id as stored, the name at the time of the export, and the person, when in the package. The name is empty when the user was deleted, and all three are when nobody but the system acted |
| `changes`, `details` | What changed and the circumstances, as JSON. Only reviewed fields are in them |

Ids inside `changes` and `details` stay the ids of the source. They match the `source_record_id` of other records in
the package. The entries are in no particular order: sort them by `occurred_at`.

### Audience of documents and folders (AMP 2.15)

`audience` on `documents` and `document_folders` says who may read the record: `requester` (clients too), `shared_it`
(the client's own IT) or `organization_private` (the workspace's own staff). The tenant-owner and co-managed exports
write it for `shared_it` only, because `client_visible` says the rest.

### Quote line description edited (AMP 2.17)

| Entity | Field | Type | Default | Meaning |
| --- | --- | --- | --- | --- |
| `quote_items` | `catalog_description_edited` | boolean | `false` | The line's description text was edited for this quote and differs from the product's text |

A package in which no line is edited declares an earlier version and has no such column, in the package and in
the CSV bundle. A package without the column restores every line with `false`.

### Tax provider settings (AMP 2.16)

The external tax calculation service a workspace uses. A package in which none of these holds a value declares an
earlier version and has none of the columns, in the package and in the CSV bundle.

| Entity | Fields | Meaning |
| --- | --- | --- |
| `workspaces` | `default_tax_provider`, `default_provider_tax_code` | The workspace's provider and its default tax code for services. Absent means none |
| `client_tax_settings` | `tax_provider` | The client's own choice. Absent inherits the workspace default; `none` is no provider |
| `invoices` | `tax_provider` | The provider that owns this invoice's tax |
| `services` | `provider_tax_code` | The provider's tax code of the service. The co-managed export leaves it out |

Only the tenant-owner export writes `workspaces`, `client_tax_settings` and `invoices` settings. The provider's documents,
queued operations and line results are not carried, and the export declares them as left out when there are any. An
invoice can therefore arrive with a `tax_provider` and no document record.

An entry made by a workflow has the type `workflow_runs` and the id of the run. The client, quote, contract or invoice
it changed is named in `changes`.

The exporter works from an allow-list of operations and of their fields (`auditEntryPolicy.ts`). An operation that is
not on it is held back.

| `record_type` | Operations that travel |
| --- | --- |
| `invoices` | `invoice_finalized`, `invoice_auto_finalize_refused` (without its `reason`), `invoice_unfinalized`, `invoice_deleted`, `invoice_tax_refreshed_external`, `bulk_invoice_operation`, and changes made through the API (`CREATE`, `UPDATE`) without replaced invoice lines |
| `transactions` | `transaction_created`, `bulk_transaction_operation` |
| `credit_tracking` | `credit_expiration`, `credit_expiration_update`, `credit_manual_expiration`, `credit_transfer`, `bulk_credit_operation` |
| `client_contracts` | `contract_auto_renewal_extension` |
| `clients` | `UPDATE` of the tax-exempt status |
| `service_prices` | `service_price.price_book_row_detached`, `service_price.price_book_row_retired` |
| `accounting_integrations` | Voids, payment reversals, exports, sync runs, mappings, connecting and disconnecting. Not: saved credentials |
| `tenant_external_entity_mappings` | `CREATE`, `UPDATE`, `UNLINK` |
| `tenant_settings` | `LOGIN_POLICY_CHANGED`, `TWO_FACTOR_ENROLLED_BY_POLICY` |
| `scim_connections` | Connection created, switched on or off, users linked and unlinked. Not: token changes |
| `algapay_invoice_delegations`, `algapay_reconciliation_discrepancies`, `algapay_command_outbox` | Withdrawals, renewals, reconciliations, resolved discrepancies and refund requests |
| `workflow_runs` | `workflow_action:clients.create`, `.update`, `.archive`, `.delete`, `.duplicate` and `workflow_action:crm.convert_quote` |

Up to three statements in `exclusions` have fixed ids. They say how many entries were held back, by group:

- `audit-entries-withheld:security` (`secret`): the credential vault, passwords and sign-in, keys and connections,
  event subscriptions of AI agents, payment methods, and downloads of import files
- `audit-entries-withheld:other` (`deferred`): the rest of the workflow log, service request processing, board
  notification rules, expired portal invitations, lookups in the accounting system, work shared with another
  organization, and any operation nobody has reviewed yet
- `audit-entries-withheld:details` (`deferred`): entries that travel without some of their fields

A field whose name looks like a secret (`password`, `token`, `api_key` and the like) is left out at any depth, even from
an entry that travels.

### Signed quote content (AMP 2.18)

| `quote_decisions` field | Meaning |
| --- | --- |
| `snapshot_id` | Identity of the captured copy, carried as it is |
| `snapshot_version` | Shape of the content; 1 |
| `snapshot_content` | JSON of what the signer was shown: text, amounts, images, agreement and layout. Ids in it are those of the source |
| `snapshot_hash` | SHA-256 of the canonical JSON of `snapshot_content`, as made at signing |
| `snapshot_standard_layout_code` | Code of the built-in layout named by the content, when it is one. Not covered by the hash |

The first four travel together or not at all. The [spec](spec.md#signed-quote-content-amp-218) says what the import
rewrites; the hash of the restored content differs from `snapshot_hash`.

### Time sheet reversal audit (AMP 2.19)

| `time_sheets` field | Meaning |
| --- | --- |
| `reversal_reason` | Why an approval was reversed |
| `reversed_at` | When it was reversed |
| `reversed_by_package_record_id` | The person who reversed it; a reference to `people` |

### Prepaid block price provenance (AMP 2.20)

| Entity | Field | Type | Default | Meaning |
| --- | --- | --- | --- | --- |
| `prepaid_block_terms`, `contract_template_prepaid_blocks`, `contract_line_preset_prepaid_blocks` | `price_provenance` | text | absent | Where the block's price came from: `custom` (chosen by hand), `inherited` (no price of its own: each issuance is priced from the catalog on its date) or `unreviewed` (a stored price from before provenance was recorded) |

`price_minor` is optional on these entities from 2.20: it is absent exactly when `price_provenance` is `inherited`.
A package in which every block has a price and is `unreviewed` or has no provenance declares an earlier version
and has no such column, in the package and in the CSV bundle. A package without the column restores every block
with no provenance, which bills its stored price as `unreviewed`.

### Price book, cadence and work item fields

| Entity | AMP fields |
| --- | --- |
| `price_books` | `name`, `effective_date`, `state`, `description`, `copied_from_package_record_id` |
| `client_billing_cycles` | `organization_package_record_id`, `billing_cycle`, `effective_date`, `period_start`, `period_end`, `active` |
| `client_billing_settings` | `organization_package_record_id`, `zero_dollar_invoice_handling`, `suppress_zero_dollar_invoices`, `anchor_day_of_month`, `anchor_month_of_year`, `anchor_day_of_week`, `anchor_reference_date`, `enable_credit_expiration`, `credit_expiration_days`, `credit_expiration_notification_days`, `credit_auto_apply_enabled`, `credit_application_order`, `credit_service_type_restriction_mode`, `credit_eligible_service_type_ids`, `has_external_credit`, `external_credit_note`, `prepaid_credit_alert_threshold_minor`, `prepaid_credit_alert_currency_code`, `bucket_usage_alert_percent`, `notify_client_on_prepaid_alert`, `prepaid_replenishment_tier`, `prepaid_credit_replenishment_amount_minor`, `prepaid_bucket_replenishment_minutes`, `prepaid_replenishment_horizon_days`, `default_time_entry_service_package_record_id` |
| `service_prices` | `price_book_package_record_id` |
| `services` | `available_from_package_record_id`, `available_from`, `available_requested_active` |
| `invoices` | `billing_cycle_package_record_id` |
| `invoice_payments` | `reversed_payment_package_record_id` |
| `time_records` | `work_item_kind`, `calendar_entry_package_record_id`, `interaction_package_record_id` |

A price book is a label and a lifecycle, not a rate source: a `service_prices`
row whose book is still `draft` or `discarded` is not an effective rate, so
restoring the price without its book would publish it. The same reference
records the book that will make a matched catalog item available, with the date
and the active state it was asked to take then.

`client_billing_cycles` carries the cadence, anchor and period window a client
is billed on, and `invoices.billing_cycle_package_record_id` links an invoice to
the period it settled. The billing engine creates a default monthly cycle when
none exists and reads these windows to decide what has already been invoiced, so
a transfer that dropped them would re-bill settled periods.

`client_billing_settings` is a client's own billing policy, one row per client:
the anchor its cycle windows are counted from, how a zero-dollar invoice is
handled, how credit expires and is drawn down, and the prepaid thresholds its
alerts and replenishment read. The cycle reader normalizes every window against
that anchor, so a restore without it re-anchors the cadence to the day the
transfer landed and changes which credit is applied to the next invoice. The
provider publishing preferences on the same native row are deliberately not
carried: they bind an external payment account, not this tenant's policy.

`invoice_payments.reversed_payment_package_record_id` is the payment row an
offsetting reversal spends. Both reversal writers key their rows on it — one in
row metadata, the other only in a `reversal:<payment row>` reference marker —
and the payment readers refuse to offer an already reversed payment for reversal
a second time. The marker is re-pointed at the restored row; a reference that is
not a marker travels untouched.

`workspaces.extension_json` additionally carries `taxSource` and
`allowExternalTaxOverride` — the tax source a client without an override
inherits — and a `numbering` array of the tenant's number sequences
(`entity_kind`, `prefix`, `prefix_date_format`, `padding_length`,
`initial_value`, `last_number`). The allocator is restored where the source left
it so the first number issued after activation cannot collide with a number a
restored invoice or quote already carries. No provider credentials travel.

`organizations.extension_json.billing.billing_contact_package_record_id` is the
client's nominated billing contact, resolved through the ledger after the
contacts themselves are written. `locations.extension_json` adds `email`,
`is_active`, `is_default` and `is_billing_address`. Invoice delivery and invoice
display read exactly these, so a reduced projection silently re-routes an
invoice or shows a different address.

`time_records.work_item_kind` restores the native work-item discriminator, with
typed deferred edges for the ad-hoc (`calendar_entry_package_record_id`) and
interaction (`interaction_package_record_id`) kinds. Without them a billable
ad-hoc or interaction entry is demoted to an unbillable category. The co-managed
profile carries none of these three fields.
