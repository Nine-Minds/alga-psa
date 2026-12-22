import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadMigrationPreflightRecords } from '@/lib/migrations/migrationPreflightService';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

it.each([
  { entity: 'time_entry', payload: { starts_at: '2026-02-01T09:00:00Z', notes: 'From package' },
    recordLabel: '2026-02-01T09:00:00Z', recordSubtitle: 'From package' },
  { entity: 'contract', payload: { name: 'Staged agreement', starts_on: '2026-02-01' },
    recordLabel: 'Staged agreement', recordSubtitle: '2026-02-01' },
])('previews a repeat import without reading the live $entity', async ({ entity, payload, recordLabel, recordSubtitle }) => {
  const fixture = itilSqliteKnex();
  try {
    // Neither destination table is accessible to this preview.
    fixture.sqlite.exec(`
      CREATE TABLE migration_jobs (tenant text, migration_job_id text);
      CREATE TABLE migration_staged_records (
        tenant text, migration_job_id text, migration_staged_record_id text, entity_type text,
        package_record_id text, source_record_id text, payload text, planned_outcome text,
        planned_match_key text, planned_target_entity_type text, planned_target_entity_id text,
        planned_conflict_candidates text, planned_field_differences text, importer_wins_fields text,
        conflict_resolution text, validation_state text, validation_errors text
      );
    `);
    const job = { tenant: 'tenant-a', migration_job_id: 'job' };
    const entryId = randomUUID();
    await fixture.db('migration_jobs').insert(job);
    await fixture.db('migration_staged_records').insert({
      ...job, entity_type: entity === 'time_entry' ? 'time_entries' : 'contracts', migration_staged_record_id: randomUUID(),
      package_record_id: 'time-1', source_record_id: '1',
      planned_outcome: 'skipped', planned_match_key: 'identity_mapping',
      planned_target_entity_type: entity, planned_target_entity_id: entryId,
      payload: JSON.stringify(payload),
    });
    const page = await loadMigrationPreflightRecords(fixture.db, job.tenant, job.migration_job_id, {});
    expect(page.records).toMatchObject([{
      recordLabel, recordSubtitle,
      plannedOutcome: 'skipped', plannedMatchKey: 'identity_mapping',
      plannedTargetEntityId: entryId, targetDisplayName: null, targetSubtitle: null,
    }]);
  } finally {
    await fixture.close();
  }
});
