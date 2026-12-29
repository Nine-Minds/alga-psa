import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export const AUTOMATIC_SPREADSHEET_PROFILE = 'automatic';

export interface MappingProfileInput {
  entityType: string;
  sourceSignature: string;
  name: string;
  mapping: Record<string, string>;
}

export async function upsertMigrationMappingProfile(
  knex: Knex | Knex.Transaction, tenant: string, userId: string, profile: MappingProfileInput,
): Promise<void> {
  const mapping = JSON.stringify(profile.mapping);
  await tenantDb(knex, tenant).table('migration_mapping_profiles')
    .insert({
      tenant,
      entity_type: profile.entityType,
      source_signature: profile.sourceSignature,
      name: profile.name,
      mapping,
      created_by: userId,
    })
    .onConflict(['tenant', 'entity_type', 'source_signature', 'name'])
    // Citus requires a literal here, rather than CURRENT_TIMESTAMP.
    .merge({ mapping, updated_at: new Date().toISOString() });
}
