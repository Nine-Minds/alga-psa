import { expect, it } from 'vitest';
import { MigrationPlanner } from '@/lib/migrations/MigrationPlanner';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

it.each([
  ['contracts', 'organizations', 'organization_package_record_id', 'CONTRACT_OWNER_UNAVAILABLE'],
  ['time_entries', 'tickets', 'ticket_package_record_id', 'TIME_ENTRY_TICKET_UNAVAILABLE'],
])('blocks only new %s whose required parent has no usable target', async (entity, parent, field, code) => {
  const fixture = itilSqliteKnex();
  try {
    fixture.sqlite.exec(`CREATE TABLE migration_staged_records (
      tenant text, migration_job_id text, entity_type text, package_record_id text, payload text,
      planned_outcome text, planned_target_entity_id text, validation_state text, validation_errors text
    )`);
    const table = () => fixture.db('migration_staged_records');
    const scope = { tenant: 'tenant', migration_job_id: 'job', validation_state: 'valid' };
    const skipped = { ...scope, entity_type: parent, planned_outcome: 'skipped', planned_target_entity_id: null, package_record_id: 'skip' };
    await table().insert([
      skipped,
      { ...skipped, tenant: 'other', planned_target_entity_id: 'foreign' },
      { ...skipped, migration_job_id: 'other', planned_target_entity_id: 'unrelated' },
      { ...skipped, package_record_id: 'identity', planned_target_entity_id: 'linked' },
      { ...skipped, package_record_id: 'new', planned_outcome: 'new' },
      { ...skipped, package_record_id: 'blocked', planned_outcome: 'new', validation_state: 'blocked' },
    ]);
    await table().insert(['skip', 'identity', 'new', 'blocked', 'missing', 'omitted'].map(id => ({
      ...scope, entity_type: entity, package_record_id: id,
      planned_outcome: id === 'omitted' ? 'skipped' : 'new', payload: JSON.stringify({ [field]: id }),
    })));
    const planner = new MigrationPlanner(fixture.db, scope.tenant);
    const issues = await planner['checkRequiredParents']('job', { [entity]: 6 });
    expect(issues).toMatchObject([{
      severity: 'blocking', code, entityType: entity, recordCount: 3, sampleRecordIds: ['blocked', 'missing', 'skip'],
    }]);
    const rows = await table().where({ entity_type: entity, validation_state: 'blocked' });
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(JSON.parse(row.validation_errors)).toMatchObject([{ code }]);
  } finally {
    await fixture.close();
  }
});
