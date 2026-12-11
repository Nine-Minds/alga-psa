import { expect, it, vi } from 'vitest';
import { ApplierContext } from '@/lib/migrations/appliers/context';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

it('evicts reference lookups after a bounded working set and resolves them again through the ledger', async () => {
  const fixture = itilSqliteKnex();
  try {
    fixture.sqlite.exec('CREATE TABLE migration_staged_records (tenant TEXT, migration_job_id TEXT, entity_type TEXT, package_record_id TEXT, namespace TEXT, source_record_id TEXT)');
    const insert = fixture.sqlite.prepare('INSERT INTO migration_staged_records VALUES (?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 1002; i++) insert.run('tenant', 'job', 'tickets', `ticket-${i}`, 'ns', `source-${i}`);
    const findMapping = vi.fn(async (_trx, key) => ({ targetEntityId: `native-${key.sourceRecordId}` }));
    const context = new ApplierContext('tenant', 'job', 1, 'actor', {}, { findMapping } as any);
    for (let i = 0; i < 1002; i++) expect(await context.resolveReference(fixture.db as any, 'tickets', `ticket-${i}`)).toBe(`native-source-${i}`);
    expect(findMapping).toHaveBeenCalledTimes(1002);
    // The oldest reference is no longer retained for the duration of the job.
    expect(await context.resolveReference(fixture.db as any, 'tickets', 'ticket-0')).toBe('native-source-0');
    expect(findMapping).toHaveBeenCalledTimes(1003);
    expect(await context.resolveReference(fixture.db as any, 'tickets', 'ticket-0')).toBe('native-source-0');
    expect(findMapping).toHaveBeenCalledTimes(1003);
  } finally { await fixture.close(); }
});
