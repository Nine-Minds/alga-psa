import type { Knex } from 'knex';

/** ON CONFLICT target for tenant_external_entity_mappings; must match idx_unique_alga_mapping. */
export function algaMappingConflictTarget(knex: Knex | Knex.Transaction): Knex.Raw {
  return knex.raw("(tenant, integration_type, alga_entity_type, alga_entity_id, COALESCE(external_realm_id, ''))");
}
