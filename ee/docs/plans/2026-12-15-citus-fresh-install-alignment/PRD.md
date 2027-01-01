# Align fresh Citus installs with production's table distribution

Status: Ready for implementation

## Problem

Hosted production runs on Citus. Most tests run on plain PostgreSQL, and the
one CI job that runs on Citus (`citus-migration-smoke.yml`) builds its database
by running the migration chain from scratch. That fresh database does not have
production's shape:

| | Production | Fresh chain on Citus 12.1 |
| --- | --- | --- |
| Distributed tables | 553 | 456 |
| Reference tables | 28 | 17 |
| Plain local tables | 132 | 238 |

Measured 2026-12-15 by comparing `citus_tables` on the production coordinator
with a database built from the combined CE+EE chain.

- 98 tables are distributed in production and plain local on a fresh chain.
  They include `time_entries`, `roles`, `user_roles`, `permissions`,
  `sessions`, `schedule_entries`, `interactions`, `tax_rates`,
  `client_locations`, the contract line tables, the quote tables and the
  invoice detail tables.
- 11 tables are reference tables in production and plain local on a fresh chain.
- 3 tables are distributed on a fresh chain and plain local in production.

Consequences:

- The Citus job tests a database production does not have. A statement Citus
  refuses in production can pass there, and a statement production accepts can
  fail there. Example: discarding a draft price book deletes from
  `service_catalog` with a subquery on `contract_line_services`. Production
  plans it; the fresh database refuses it because `contract_line_services` is
  not distributed. That one test keeps
  `ampMigrationPipeline.integration.test.ts` out of the Citus list.
- A new Citus installation built from the chain would run with 98 tenant tables
  on the coordinator. Joins between those and distributed tables are planned as
  subplans over loopback connections, and Citus refuses some outright.

## Goals

1. After the migration chain runs on Citus, every table that exists in both
   places has the same Citus table type as in production.
2. CI fails when a fresh chain and the recorded production shape disagree.
3. `ampMigrationPipeline.integration.test.ts` runs in the Citus job and passes.
4. Nothing changes on production, and nothing changes on plain PostgreSQL.

## Non-goals

- Changing production's distribution. The three tables that are local in
  production and distributed on a fresh chain
  (`google_email_provider_config`, `microsoft_email_provider_config`,
  `service_catalog_mode_defaults`) are recorded as known differences, not fixed
  here.
- `vectors`: distributed in production, absent on a fresh Citus chain because
  the Citus image has no pgvector.
- Moving the whole integration suite to Citus.
- Re-enabling triggers on distributed tables.

## Approach

Forward-only migrations in `server/migrations/`, built on
`distributeLocalTenantTables` in `server/migrations/utils/citusDistribution.cjs`.
The helper already is a no-op on plain PostgreSQL and for tables that are
distributed, repairs orphaned references, drops named triggers, moves all
pending tables in one transaction, and truncates leftover local heap data.
`server/migrations/20261115120500_distribute_notification_tables.cjs` is the
model: `exports.config = { transaction: false }`, an empty `down`.

The helper has no reference-table path. Add one beside it
(`convertLocalReferenceTables` or similar) with the same guards.

### Order

1. Reference tables (11).
2. Tables that convert unchanged (82).
3. Tables that need a change first (16), each after the tables it references.

### Reference tables

`countries`, `standard_boards`, `standard_categories`,
`standard_invoice_templates`, `standard_priorities`, `standard_service_types`,
`standard_task_types`, `system_interaction_types`, `tax_rate_thresholds`,
`tenant_companies`, `time_period_settings`.

On a fresh chain `tenant_companies` and `time_period_settings` refuse with
"foreign keys from reference tables and local tables to distributed tables are
not supported". Find the foreign key each carries to a distributed table,
confirm production has no such key, and drop it on Citus before converting.
`standard_service_types` and `system_interaction_types` did not convert in the
experiment; the cause was not isolated. Establish it first.

### Tables that convert unchanged

In a scratch database each of these accepted
`create_distributed_table(<table>, 'tenant', colocate_with => 'tenants')` with
no other change:

`approval_levels`, `approval_thresholds`, `asset_associations`, `asset_history`,
`asset_relationships`, `attribute_definitions`, `bucket_usage`, `chats`, `client_billing_cycles`,
`client_billing_settings`, `client_locations`, `client_tax_rates`, `client_tax_settings`,
`conditional_display_rules`, `contract_line_discounts`, `contract_line_service_bucket_config`,
`contract_line_service_hourly_config`, `custom_fields`, `custom_task_types`,
`default_billing_settings`, `document_associations`, `document_block_content`, `document_content`,
`document_versions`, `email_processed_attachments`, `email_processed_messages`, `event_catalog`,
`invoice_annotations`, `invoice_charge_details`, `invoice_charge_fixed_details`, `job_details`,
`jobs`, `layout_blocks`, `messages`, `mobile_device_assets`, `network_device_assets`, `next_number`,
`permissions`, `policies`, `printer_assets`, `project_materials`, `project_task_dependencies`,
`project_ticket_links`, `provider_events`, `quote_access_links`, `quote_activities`,
`quote_document_templates`, `quote_items`, `quotes`, `resources`, `role_permissions`, `roles`,
`schedule_conflicts`, `schedule_entries`, `schedule_entry_assignees`, `server_assets`,
`service_rate_tiers`, `sessions`, `tag_definitions`, `tag_mappings`, `tag_references`,
`task_checklist_items`, `task_resources`, `tax_rates`, `tax_regions`, `team_members`,
`template_sections`, `tenant_settings`, `tenant_time_period_settings`, `ticket_materials`,
`ticket_resources`, `time_period_types`, `time_periods`, `time_sheet_comments`, `time_sheets`,
`user_preferences`, `user_roles`, `user_type_rates`, `workflow_form_definitions`,
`workflow_form_schemas`, `workflow_task_history`, `workstation_assets`

The experiment ran them one at a time in three passes, so foreign-key order was
not established. Derive it from `pg_constraint`.

### Tables that need a change first

| Table | Refusal on a fresh chain | Production (checked 2026-12-15) | Change on Citus |
| --- | --- | --- | --- |
| `contract_line_services` | has trigger `billing_semantics_mutation` | no trigger | drop trigger |
| `contract_line_service_fixed_config` | same | no trigger | drop trigger |
| `contract_line_service_rate_tiers` | same | no trigger | drop trigger |
| `contract_line_service_usage_config` | same | no trigger | drop trigger |
| `usage_tracking` | same | no trigger | drop trigger |
| `interactions` | has trigger `validate_interaction_type_trigger` | no trigger | drop trigger |
| `time_entries` | `UNIQUE (entry_id)` lacks `tenant` | only `PRIMARY KEY (tenant, entry_id)` | drop the unique key |
| `contract_templates` | `UNIQUE (template_id)` lacks `tenant` | only `PRIMARY KEY (tenant, template_id)` | drop the unique key |
| `quote_document_template_assignments` | `PRIMARY KEY (assignment_id)` | `PRIMARY KEY (tenant, assignment_id)` | rebuild the primary key |
| `tax_components` | a unique or exclusion constraint without `tenant`; not identified | `PRIMARY KEY (tenant, tax_component_id)` | identify, then drop or rebuild |
| `contract_template_lines` | references `contract_templates` | distributed | after its parent |
| `contract_template_line_prepaid_blocks` | references `contract_template_lines` | distributed | after its parent |
| `invoice_time_entries` | references `time_entries` | distributed | after its parent |
| `invoice_usage_records` | references `usage_tracking` | distributed | after its parent |
| `interaction_types` | references `system_interaction_types` | distributed | after the reference table |
| `service_types` | references `standard_service_types` | distributed | after the reference table |

For every row, read production's actual triggers, constraints and foreign keys
before writing the change. The column above records what was checked, which is
triggers and primary or unique keys on the tables named; foreign keys and
indexes were not compared.

A dropped unique key that the application relies on for a lookup still needs
its index: replace it with `(tenant, <column>)` if production has one.

### Triggers

Citus refuses a trigger on a distributed table, so production already runs
without the six triggers above. `supportsTriggers` in the helper documents the
rule: on a distributed table the invariant rests on the application path that
writes it. Dropping them on a fresh Citus chain therefore matches production.
Do not remove them for plain PostgreSQL.

`server/migrations/20260904130000_billing_semantics_lock.cjs` creates
`billing_semantics_mutation`. Confirm it skips distributed tables, so a later
re-run does not recreate the trigger on Citus.

### Recorded shape and the CI check

Add a checked-in manifest of the expected Citus table type per table
(`distributed`, `reference`, or `local`), generated from production's
`citus_tables` plus the list of plain tables. Add a script that compares a
database with the manifest and prints each difference, and run it in
`citus-migration-smoke.yml` in place of the current spot check
("Assert tables were distributed").

The manifest carries the known differences explicitly: the three reverse
cases, `vectors`, and any table that exists on only one side. A table missing
from the manifest fails the check, so a new migration has to state where its
table belongs.

### The AMP pipeline test

Add `server/src/test/integration/ampMigrationPipeline.integration.test.ts` to
`scripts/lib/citus-runtime-inventory.mjs`. With `contract_line_services`
distributed, its one failing test (discarding a draft price book) should pass.
It adds about three minutes to the Citus job, which took about 31 minutes with
five other AMP files and has a 45-minute limit. If the job gets close to the
limit, split the runtime step into two jobs; do not drop files.

## Risks

- **A listed table that is not distributed in production.** The migration
  would distribute it during a production deploy, taking locks and copying
  rows. The lists come from production's `citus_tables`, so none should be.
  Re-run the production query below immediately before merge and confirm every
  listed table is already distributed or a reference table.
- **Existing Citus tests start failing.** The files in the Citus list (14 today, 19
  with the AMP files pending in a separate change) have only run against the
  fresh shape. Some may fail once 109 more tables are
  distributed. Each such failure is either a test fixture Citus refuses or a
  statement production also refuses. Plan each on production with `EXPLAIN`
  (no execution) to tell which.
- **Leftover local heap rows.** `create_distributed_table` leaves the original
  rows in the coordinator heap, where they break later unique index builds. The
  helper truncates them; verify with `pg_relation_size` that each converted
  table's parent heap is empty.
- **Foreign keys silently dropped.** A foreign key between a distributed and a
  local table cannot exist. Converting a table can require dropping one. Record
  every dropped key and confirm production lacks it.

## Rollout

Forward-only. No-op on plain PostgreSQL and on production. It takes effect on
the CI Citus database and on any new Citus installation.

## Verification

Run on Citus 12.1, single node, the version and topology production uses.

1. **Fresh chain matches the manifest.** Build a database from the combined
   chain and run the comparison script: no differences.
2. **Plain PostgreSQL unchanged.** The chain runs on the pinned pgvector image
   with no new statements executed by these migrations.
3. **Idempotent.** Delete the new migrations' rows from `knex_migrations` and
   run `migrate:latest` again: no error, no change.
4. **Upgrade with data.** Build a database up to the migration before these,
   insert rows into several of the listed tables (including rows that point at
   a missing parent), run the new migrations, and confirm the rows are on the
   shards, orphans were handled as the helper documents, and parent heaps are
   empty.
5. **Production is untouched.** Before merge, run the read-only production
   query and confirm zero listed tables are pending.
6. **Citus job green** with the pipeline file in the list, and the job's
   duration recorded.

## Acceptance

- The comparison script reports no differences on a fresh Citus chain.
- The Citus job runs the comparison and fails on a difference.
- `ampMigrationPipeline.integration.test.ts` is in the Citus list and passes.
- The production query shows nothing pending before merge.
  Done 2026-12-17: no rows for the 109 tables. See the scratchpad.
- Every trigger, constraint and foreign key the migrations drop is listed in
  the migration header with the production evidence for it.
