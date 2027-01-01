# Scratchpad — entity-delete-external-mapping-cleanup

Ticket: alga-2026-0002768

## Discoveries

- `deleteEntityWithValidation` (`packages/core/src/server/deletion/deletionActions.ts`)
  validates via `packages/core/src/config/deletion/index.ts`, then calls the
  caller's `performDelete` in one transaction. It has no notion of rows an
  entity owns; each caller cleans up by hand. That is where the declaration
  belongs.
- Five service/product delete paths (see PRD table). Two REST paths delete
  `service_catalog` with no dependency validation at all.
- `deleteProductPermanently` re-implements clean-up that overlaps
  `Service.delete` (`packages/billing/src/models/service.ts`) but not exactly:
  it also deletes `service_prices` and `service_rate_tiers` (FK cascades cover
  them; it does it explicitly), while only `Service.delete` clears
  `service_request_definitions.linked_service_id`. Reconcile into one list in
  `Service.delete`.
- `deleteAsset` (`packages/assets/src/actions/assetActions.ts`) is the only
  delete that removes its `tenant_external_entity_mappings` rows. `deleteClient`
  (`packages/clients/src/actions/clientActions.ts`) does not.
- Engine callers (2026-11-11): asset, board, category, client, contract_line,
  document, interaction_type, invoice_template, priority, project, quote, role,
  schedule_entry, service, status, survey_template, tax_rate, team, ticket,
  user, plus reference data. Contact has a deletion config but no engine
  caller, so contacts are out of scope.
- `idx_unique_alga_mapping` is total (upserts infer it, see migration
  `20261027130000`); `idx_unique_external_mapping` is partial on
  `deleted_at IS NULL` and, since `20261029170000`, shares QBO
  service/discount/tax_code targets. Deleting rows only ever frees targets.
- Tombstones (`deleted_at` set, `sync_status = 'unlinked'`) matter only for the
  invoice relink-or-recreate path. Service/client/contact tombstones of a
  deleted entity have no reader.

## Production evidence (2026-11-11, read-only, identifiers stripped)

Orphan census by `alga_entity_type`, rows whose Alga entity no longer exists:

| type | integration | orphans | tenants |
| --- | --- | --- | --- |
| service | quickbooks_online | 45 | 2 |
| service | xero | 2 | 2 |
| invoice | xero | 3 | 2 |
| invoice | quickbooks_csv | 1 | 1 |
| client / contact / asset | all | 0 | 0 |

Taken after support removed 16 orphaned QBO service mappings by hand for
alga-2026-0002768. All QBO orphans were created by a single QBO item import and
the services were deleted afterwards.

Census query shape (one branch per type):

```sql
SELECT m.integration_type, count(*), count(DISTINCT m.tenant)
FROM tenant_external_entity_mappings m
WHERE m.alga_entity_type = 'service'
  AND NOT EXISTS (SELECT 1 FROM service_catalog s
                  WHERE s.tenant = m.tenant AND s.service_id::text = m.alga_entity_id)
GROUP BY 1;
```

## Gotchas

- `alga_entity_id` is `varchar(255)`; compare with `service_id::text`.
- Prod sits behind a transaction-mode pooler: temp tables do not survive
  between statements outside an explicit transaction.
- Citus: keep `tenant = ?` in every mapping delete so it routes to one shard.

## Decisions

- Hard delete, not tombstone: a mapping whose Alga entity is gone has no
  reader, and tombstoning it would keep `idx_unique_alga_mapping` occupied for
  nothing.
- Invoices stay out: their delete/void semantics are separate and deliberate.
