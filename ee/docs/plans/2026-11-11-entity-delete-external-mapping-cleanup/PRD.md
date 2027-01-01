# PRD — Deleting an entity removes its external mappings

- Slug: `entity-delete-external-mapping-cleanup`
- Date: `2026-11-11`
- Status: Draft
- Ticket: alga-2026-0002768

## Summary

Deleting a service or product from the service catalog leaves its rows in
`tenant_external_entity_mappings` behind. The rows point at an `alga_entity_id`
that no longer exists, the mapping screens hide them, and while they were live
they reserved their external target (a QuickBooks Online item) so the same item
could not be mapped to a replacement service ("A mapping already exists for this
entity"). Support has to delete them by hand in production.

The fix makes the deletion engine own this: an entity type declares that it
carries external mappings, and deleting it removes them in the same transaction.
Every service and product delete path is routed through that engine so the
cleanup cannot be bypassed.

## Problem

There are five ways to delete a service catalog row, and none removes its
external mappings:

| Path | File | Validates dependencies | Removes mappings |
| --- | --- | --- | --- |
| `deleteService` server action (Service Catalog screen, single and bulk) | `packages/billing/src/actions/serviceActions.ts` | yes, via `deleteEntityWithValidation('service')` | no |
| `deleteProductPermanently` server action (Products screen, single and bulk) | `packages/billing/src/actions/serviceActions.ts` | hand-rolled `checkProductCanBeDeleted` | no |
| `deleteServiceAsync` | `packages/clients/src/lib/billingHelpers.ts` | no | no |
| `DELETE /api/v1/services/{id}` | `server/src/lib/api/services/ServiceCatalogService.ts` | no | no |
| `DELETE /api/v1/products/{id}` | `server/src/lib/api/services/ProductCatalogService.ts` | no | no |

Each path also does its own subset of reference cleanup (`Service.delete` clears
nullable references; `deleteProductPermanently` clears a similar but different
set; the REST paths clear nothing). The same leak exists for clients:
`deleteClient` goes through the deletion engine but never touches
`tenant_external_entity_mappings`. Assets are the one entity whose delete path
removes its mappings, by hand (`packages/assets/src/actions/assetActions.ts`).

Production evidence (2026-11-11, read-only): 47 orphaned `service` mappings across
4 tenants (45 `quickbooks_online`, 2 `xero`) after support removed 16 by hand for
alga-2026-0002768. All orphans came from products deleted after a QuickBooks
item import. No `client`, `contact` or `asset` orphans exist today, but nothing
prevents them for clients.

Since migration `20261029170000` (alga-2026-0002899) several services may share
one QBO item, so a live orphan no longer blocks remapping a QBO service. It
still blocks for every exclusive target type, it still appears in counts and
exports that read the mapping table, and it is dead data either way.

## Goals

1. Deleting a service, product or client removes every
   `tenant_external_entity_mappings` row for that entity, across all integration
   types, live and tombstoned, in the same transaction as the delete.
2. The removal is declared once in the deletion engine config, not repeated in
   each delete path.
3. Every service/product delete path goes through one validated delete, so the
   dependency checks and the cleanup cannot be skipped by any entry point.
4. Existing orphaned `service` mappings are removed by a one-time data migration.

## Non-goals

- Invoice mappings. Invoices have their own unlink/tombstone and
  relink-or-recreate semantics tied to remote documents; hard-deleting an
  invoice is governed by `hardDeleteInvoice`. 4 orphaned invoice mappings exist
  in production; they are left for a separate review.
- Payment term, tax code, discount and service category mappings: their Alga
  side is not a row deleted through the engine. Out of scope.
- Deleting or voiding anything in the external system. Only Alga's mapping rows
  are removed.
- Showing orphaned mappings in the mapping UI.
- Contacts. Contact deletion does not go through the deletion engine today, so
  it cannot inherit the declaration. RMM contact mappings (`rmm:*`) have no
  orphans in production; moving contact deletion onto the engine is a separate
  change.

## Users and Primary Flows

- MSP billing admin deletes a service or product (single or bulk) that was
  mapped to a QuickBooks Online, QuickBooks Desktop/CSV or Xero item. Afterwards
  the external item is free to map to another service, and no hidden row
  remains.
- MSP admin deletes a client that was mapped to an accounting
  customer or a PSA/RMM integration record. Same outcome.
- An API client calls `DELETE /api/v1/services/{id}` or
  `DELETE /api/v1/products/{id}`. It now gets the same dependency validation as
  the UI (a conflict response listing blockers when the service is in use) and
  the same cleanup.

## UX / UI Notes

No new UI. The existing delete confirmation and dependency-blocked messages are
unchanged. The REST endpoints gain the dependency-blocked response they lacked;
it uses the existing API error shape for conflicts.

## Requirements

### Functional Requirements

- `EntityDeletionConfig` gains an optional declaration of the
  `alga_entity_type` values whose external mappings an entity owns (for example
  `service` owns `service`; `client` owns `client`).
- `deleteEntityWithValidation` deletes `tenant_external_entity_mappings` rows
  where `tenant` matches, `alga_entity_type` is one of the declared types and
  `alga_entity_id` equals the deleted entity id, after `performDelete` succeeds
  and inside the same transaction. A failure rolls back the whole delete.
- `service` and `client` configs declare their mapping types.
  `asset` declares its type and its hand-written mapping delete is removed.
- `deleteProductPermanently`, `deleteServiceAsync`,
  `ServiceCatalogService.delete` and `ProductCatalogService.delete` delegate to
  the same validated service delete as `deleteService`. The duplicated
  reference clean-up in `deleteProductPermanently` is folded into
  `Service.delete` so one function owns it; `checkProductCanBeDeleted`'s checks
  are covered by the `service` deletion config (add any it checks that the
  config lacks).
- A data migration deletes `service` mappings whose `alga_entity_id` has no
  `service_catalog` row in the same tenant.

### Non-functional Requirements

- Citus: the mapping delete is a single-shard statement (tenant in the WHERE
  clause). The data migration iterates tenants and deletes per tenant; it does
  not join the mapping table to `service_catalog` across tenants in one
  statement.
- The migration is idempotent and safe to re-run.

## Data / API / Integrations

- Table: `tenant_external_entity_mappings` (distributed by `tenant`). No schema
  change.
- `idx_unique_alga_mapping` stays total and `idx_unique_external_mapping` stays
  partial on `deleted_at IS NULL`; removing rows can only free targets.
- Tombstoned rows for a deleted service or client are removed too: their
  relink-or-recreate meaning applies only to invoices, which are out of scope.
- REST: `DELETE /api/v1/services/{id}` and `DELETE /api/v1/products/{id}` now
  return a conflict when the service has blocking dependencies. Update their
  OpenAPI descriptions.

## Security / Permissions

Unchanged. Each delete path keeps its existing permission check
(`service:delete`, `client:delete`).

## Rollout / Migration

- Ship the code and the data migration together. The migration only removes
  rows whose owning entity is already gone.
- `down` is a no-op (the removed rows referenced nothing).

## Open Questions

- Should the REST delete endpoints keep a hard-delete without validation for
  any integration that relies on it today? Assumed no: the UI and the API
  should enforce the same rule.

## Acceptance Criteria (Definition of Done)

- Deleting a mapped service through any of the five paths leaves no
  `tenant_external_entity_mappings` row for it, and the external item can be
  mapped to another service immediately.
- Deleting a mapped client leaves no mapping row for it.
- Asset deletion still removes its mappings, now via the engine declaration.
- A service with blocking dependencies cannot be deleted through the REST API.
- After the migration, no `service` mapping in any tenant points at a missing
  `service_catalog` row.
