# Alga Migration Package decisions

## Package reader

AMP v1 reads SQLite with Node's built-in `node:sqlite` `DatabaseSync` API. The reader opens the uploaded file from a sandboxed temporary location with `readOnly: true` and `allowExtension: false`. It uses parameterized `SELECT` queries against an allowlisted table and column set after checking the exact schema and supported format version. The file is never attached to Postgres, executed, or modified.

This keeps untrusted package content inside a narrow reader boundary. Uploaded SQL, triggers, views, indexes, functions, and `PRAGMA`s are not executed. `sqlite_master` is read only to verify the schema. The reader also enforces the format's package limits: 1 GiB, 5,000,000 rows per entity, 20,000,000 rows total, 64 KiB text values, and bounded extension JSON. Stored imports are additionally bounded by the storage upload policy (500 MiB by default); workspace export retains its independent 500,000-row per-entity memory bound.

`better-sqlite3` was rejected because it adds a native module build to every container without adding a needed AMP capability. `sql.js` and other JavaScript/WASM readers were rejected because Node already provides the required local, read-only SQLite interface. `node:sqlite` still produces an experimental warning, so AMP keeps it behind an `AmpSqliteReader` seam. The test image uses Node 22, and the root runtime range is `>=22 <27`.

## v1 contract and access

AMP v1 accepts these canonical entities, in apply order: organizations, locations, contacts, tickets, ticket comments, and assets. An organization is the neutral package name for an Alga client.

Application is create-only. Before a record is applied, AMP checks `migration_identity_mappings` for the same `(tenant, namespace, entity_type, source_record_id)`. A match is skipped as already applied. AMP never fuzzy matches names or email addresses, and it does not update a target by source key in v1.

AMP extends the existing `import_export` permission resource. `read` lists jobs and reads sanitized reports. `manage` uploads packages, configures and preflights jobs, executes or cancels jobs, and downloads source or result artifacts.

## Migration ledger boundary

The future `migration_*` tables are a separate staging and ledger model. They are not an extension of `import_job_items` or `external_entity_mappings`. Those legacy tables both have asset foreign keys, so their row model cannot represent AMP's six entity types or their relationships.

The legacy asset-import implementation remains in place through the transition. AMP retains its useful patterns: tenant-aware StorageService persistence, pg-boss job wiring, import/export permissions, preview and reporting concepts. It does not reuse its asset-bound storage model or jobs as AMP storage.

## Entity application map

An applier runs as a worker with an explicit tenant, transaction, and migration actor. Server actions wrapped with `withAuth` assume an interactive session and must not be called from that worker. When a suitable model API is available, the applier calls it. Otherwise it must re-express the listed model-layer invariants in a transaction-scoped Phase 3 API.

| AMP entity | Existing creation path | Worker assessment and Phase 3 boundary |
| --- | --- | --- |
| Organizations | `packages/clients/src/actions/clientActions.ts` → `createClient` | Session-bound: `withAuth`, MSP permission checks, tenant knex creation, tax/default billing-profile provisioning, and workflow publication use the request user. There is no equivalent transaction-scoped client model create API. The organization applier must introduce or use a model-layer operation that preserves structural validation, default billing profile/contract provisioning, and post-commit events with an explicit migration actor. |
| Locations | `packages/clients/src/models/clientLocation.ts` → `createLocation(trx, tenant, clientId, data)`; interactive wrapper: `packages/clients/src/actions/clientLocationActions.ts` → `createClientLocation` | Usable non-interactively. `createLocation` takes an explicit transaction and tenant, locks the client, requires an active default location, and preserves the one-default-location invariant. Do not call the `withAuth` action. |
| Contacts | `shared/models/contactModel.ts` → `ContactModel.createContact(input, tenant, trx)`; interactive wrapper: `packages/clients/src/actions/contact-actions/contactActions.tsx` → `addContact` | Usable non-interactively at the model layer. The action is session-bound for permission checks and workflow publication; the applier must authorize before dispatch and preserve required post-commit event behavior with its migration actor. |
| Tickets | `shared/models/ticketModel.ts` → `TicketModel.createTicket` or `createTicketWithRetry`; existing import caller: `packages/tickets/src/actions/ticketImportActions.ts` | Usable non-interactively at the model layer. The action-level paths in `ticketActions.ts` and `ticketImportActions.ts` are `withAuth` and use a request user. AMP passes its preflight-resolved board, status, priority, requester/client, location, and optional assignee explicitly, and retains the model's board/status, reference, billing-profile, numbering, and business-rule validation. |
| Ticket comments | `shared/models/ticketModel.ts` → `TicketModel.createComment`; existing sessionless-style caller: `packages/tickets/src/actions/inboundActions.ts` | Usable non-interactively at the model layer. `packages/tickets/src/actions/comment-actions/commentActions.ts` is session-bound and derives author type and client-portal authorization from the request user. AMP must pass an explicit migration/system author policy and preserve ticket/contact ownership, thread, visibility, validation, and post-commit event invariants. |
| Assets | `packages/assets/src/actions/assetActions.ts` → `createAssetRecord(knex, tenant, actorUserId, data)`; interactive wrapper: `createAsset` | The `createAsset` action is session-bound. `createAssetRecord` is intentionally sessionless and accepts an actor, but it opens and commits its own transaction. It validates asset type/custom attributes, resolves the client location, writes asset history, and publishes workflow events. Phase 3 needs a transaction-scoped variant or a model-layer extraction so the asset mutation, AMP outcome, and identity mapping commit atomically. |

## Future Citus schema design

Every future `migration_*` table is tenant-scoped and distributed by `tenant`, colocated with `tenants`. This matches `server/migrations/utils/citusDistribution.cjs` and the existing composite-key/RLS pattern. Each table starts with `tenant` and uses `(tenant, <table-id>)` as its primary key. All internal references use composite `(tenant, foreign-id)` foreign keys. RLS uses the standard tenant policy. A future migration will use `ensureTenantDistribution(knex, table)` and set `exports.config = { transaction: false }`; no migration is part of this decision record.

The initial index set is:

| Table | Primary/unique constraint | Supporting indexes |
| --- | --- | --- |
| `migration_jobs` | `(tenant, migration_job_id)` | `(tenant, state, created_at DESC)`, `(tenant, owner_user_id, created_at DESC)`, `(tenant, package_sha256)`, `(tenant, source_file_id)` |
| `migration_job_entities` | `(tenant, migration_job_entity_id)`; unique `(tenant, migration_job_id, entity_type)` | `(tenant, migration_job_id, phase)` |
| `migration_staged_records` | `(tenant, migration_staged_record_id)`; unique `(tenant, migration_job_id, entity_type, package_record_id)` | `(tenant, migration_job_id, entity_type, validation_state, package_record_id)`, `(tenant, migration_job_id, source_record_id)` |
| `migration_record_outcomes` | `(tenant, migration_record_outcome_id)`; unique `(tenant, migration_staged_record_id, attempt)` | `(tenant, migration_staged_record_id, created_at)`, `(tenant, migration_job_id, action, created_at)` if `migration_job_id` is denormalized for reporting |
| `migration_identity_mappings` | `(tenant, migration_identity_mapping_id)`; unique `(tenant, namespace, entity_type, source_record_id)` | `(tenant, target_entity_type, target_entity_id)` |
| `migration_mapping_profiles` | `(tenant, migration_mapping_profile_id)`; unique `(tenant, entity_type, source_signature, name)` | `(tenant, entity_type, source_signature, updated_at DESC)` |
| `migration_reports` | `(tenant, migration_report_id)`; unique `(tenant, migration_job_id, report_type)` | `(tenant, migration_job_id, created_at DESC)` |

These keys keep tenant equality in every join, allowing Citus to route job, staging, ledger, and identity work to one colocated shard. The final migration must verify actual column names against Phase 1/2 types before creating the indexes; this record intentionally specifies no DDL.

## AMP 2.0.0: workspace export and restore (card 7d269f5a)

AMP 2.0.0 replaces the co-managed portable archive that shipped earlier. One archive format and one import
engine remain. Nothing reads, converts or migrates a portable archive or an AMP 1 bare SQLite file; both are
rejected by structure checks. The decisions below supersede the v1 container, the 250 MB limit and the
six-entity roster above.

1. **ZIP container.** A package is a ZIP holding `data.sqlite` plus entries named
   `attachments/<first-two-hex>/<lowercase-sha256>`. Entry names derive from validated content digests, so a
   package never names a filesystem path. Directories, links, encryption, ZIP64, multi-disk archives,
   traversal, duplicate names and unlisted entries are invalid. The SDK reads and writes ZIP with a small
   in-repo implementation (`zip.ts`) instead of a library: libraries evaluated hold the archive or every
   entry in memory, which the size caps make unacceptable. Reading holds at most one entry, capped at its
   declared size; writing copies `data.sqlite` in chunks and compresses one attachment at a time.
2. **Two allowlisted tables.** `attachments` is an ownership index (entity reference, `sha256`, `size`,
   optional media type and name). `exclusions` records declared omissions with a `reason` (`msp_private`,
   `commercial`, `secret`, `deferred`, `attachment_unreadable`). `package_diagnostics` stays separate producer
   commentary and is never a declared exclusion.
3. **Two hashes.** `content_sha256` covers entity tables, `external_identifiers`, `custom_field_values`,
   `attachments` and `exclusions`. `attachments_sha256` hashes the sorted unique `(sha256, size)` lines, so the
   file set is provable before any file I/O.
4. **Caps on expanded bytes.** 100 MiB per attachment, 1 GiB total expanded and 1 GiB compressed, 50 000
   entries. Consumers check declared sizes, count actual expanded bytes while writing, and verify size, CRC-32
   and SHA-256 before an entry is used.
5. **One snapshot.** The producer reads records and file metadata in one repeatable-read transaction, captures
   each file before releasing it, verifies size and digest, and then seals the package. A missing, changed or
   unreadable object becomes an `attachment_unreadable` exclusion, never a dangling reference.
6. **The credential vault is excluded** with reason `secret`. No secret is serialized, so no passphrase wraps the
   package. Connections require reauthorization in the target.
7. **No producer registry.** The portable contributor registry is not ported. One extractor map
   (`workspaceMapping.ts`) maps Alga tables to neutral entities.
8. **Restore is AMP import.** The existing create-only, idempotent stager, ledger and appliers admit a workspace
   package under four target policies: `createTargetTenant`, `deactivateImportedUsers`,
   `requireReauthForConnections`, `pauseDispatch`. The target tenant is created suspended with reason
   `amp_workspace_review` and is never activated by import. Only engine-owned job columns
   (`created_target`, `target_policies`) can claim these policies; editable configuration cannot. A package is
   admitted only into a target it created, or into that same target on retry (package hash and target UUID bind
   the job). Cross-tenant and native identifiers are never trusted: references resolve through the target's
   identity ledger only. Since 2026-12-21 a second admission lets the admin of an existing new tenant restore a
   tenant-owner export into it from Settings (`existingTarget` with `admission: 'tenant_admin'`, suspension
   reason `amp_tenant_import`); there, packaged settings are matched to the ones tenant creation made.
9. **Neutral extended entities.** About a hundred workspace entities travel as opaque package identities with
   typed business fields. `AMP_WORKSPACE_FIELDS` and the conformance fixture are the semantic catalog; the
   Alga-schema mapping lives on the Alga side. Consumers without a native domain report the limitation instead
   of discarding records.

10. **A tenant's stock and orders are its own entities.** `suppliers`, `inventory_locations`, `inventory_levels`
   and the others of AMP 2.8 (2026-12-22) are separate from the core `products`, `vendor_products`,
   `stock_locations` and `product_stock`, which import another system's lists and match them by SKU. A native
   record needs every field and never a guess, as with `billing_contracts` and `contracts`. A pointer to one of
   several record types becomes typed references and a kind (`AMP_SOURCE_REFERENCES`). AMP 2.9 (2026-12-24) added
   contract buckets, prepaid blocks, usage totals, discounts and special tax rules. Where the product has such a pointer
   without a kind, the exporter looks the type up (`lookedUpLinks.ts`) and fills the reference that fits. AMP 2.11
   (2026-12-26) added contract templates and line presets. A key the product makes of identities, such as the one of a
   template price, does not travel: the importer makes it again from the references. AMP 2.12
   (2026-12-26) added marketplace pricing. What a connected provider reported is not exported, because the provider
   reports it again. A rule that needs it carries the provider's own name for it (`offer_link`, `subscription_link`) and is
   restored switched off: an active quantity link without its costs would hold charges back. These tables exist in
   Enterprise only. They are listed in `AMP_OPTIONAL_DOMAIN_TABLES`, so that a Community installation imports the rest
   of the package and reports them, where any other missing table stops the import.
11. **Details of a core record are additive columns, written for the tenant owner only.** AMP 2.10 (2026-12-24) adds the
   missing fields to the core tables and the workspace entities instead of a second entity per record, and tags,
   invoice custom fields and attribute definitions as entities of their own. The co-managed export writes none of them
   (`AMP_TENANT_OWNER_TABLES`, `TENANT_OWNER_FIELDS`), so its content stays what it was. A core field can name a record
   that is applied later, such as an account manager; those links are set in a pass after all records. An unfinished
   SLA clock is restored paused, because a running one would escalate tickets by the time the move took.
12. **The audit log travels by an allow-list, and arrives as history.** AMP 2.13 (2026-12-27) adds `audit_entries` for the
   tenant owner. The log has many writers and some store whole request bodies, so operations and their fields are
   listed, the default is to hold back, and a test reads the source for writers without a decision. An imported entry is an
   inert row without a user: the product reads its own audit rows to decide things (`priceBooks.ts`), and an old event must
   not count as one of the new workspace. It is the first record type that is read page by page to disk, because a log
   outgrows the memory an export may use. Its entries are not sorted by time, which would need an index or a large sort.

13. **A file whose access rule does not travel is its own table.** AMP 2.14 (2026-12-28) added
   `protected_files` for the published files of named ticket conversations. An `attachments` row needs
   an owner record, and an import turns it into a tenant file that any user holding its id can
   download; a conversation's file must not become that. A protected row has no owner, and no importer
   stages its bytes. Only a package that holds one declares 2.14.0 (`packageFormatVersion`), so
   co-managed packages and connector packages keep 2.13.0, and an older destination refuses exactly the
   packages it would not know how to protect. Restoring the files needs the conversations and their
   audiences to travel first; that is a later minor.
14. **A document's audience travels only where `client_visible` cannot say it.** AMP 2.15 (2026-12-30) added
   `audience` to `documents` and `document_folders`. The product still enforces `is_client_visible` for clients, and
   writers may change that flag without the audience, so the flag decides what clients see and `audience` adds
   `shared_it`. As with 2.14, only a package that holds one declares the new minor, so older destinations keep importing
   the rest. The import writes both columns so that they agree, and a contradiction narrows.
15. **Tax provider choices travel; what the provider holds does not.** AMP 2.16 (2026-12-30) added the tax provider
   settings to `workspaces`, `client_tax_settings`, `invoices` and `services`. As with 2.14 and 2.15, only a package
   that holds one declares the new minor. An older destination has to refuse such a package: dropping the provider
   would bill the tenant with internal tax. `tax_provider_documents`, `tax_provider_operations` and
   `tax_provider_line_results` are one uncarried area that stays behind for good (`tax_provider_records`). They describe
   documents in the source tenant's account with the provider, and replaying them could commit or void documents there.
   Invoices keep their `tax_provider`, so code that reads it must accept an invoice without a document row. Credentials
   are never exported.

Export is served only through the capability-gated co-managed customer-admin surface (`co-managed:serves`). The
tenant comes from the verified session. The package is written to private temporary disk and streamed from disk
in chunks with a `Content-Length` set on the response (Next.js strips it from streamed App Route responses, so
the browser sees chunked transfer; see `security.md`). It is deleted when the download ends, is cancelled or is
aborted; a package that is never pulled is removed by the 24-hour temporary-directory sweep. The migration that
introduces the import columns also drops the four retired restore tables irreversibly (`down` throws):
`portable_workspace_activations`, `portable_workspace_restore_uploads`, `portable_workspace_restores` and
`portable_restore_suspensions`.
