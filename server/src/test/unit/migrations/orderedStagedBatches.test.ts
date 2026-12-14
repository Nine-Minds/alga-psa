import { afterEach, beforeEach, expect, it } from 'vitest';
import { orderedStagedBatches } from '@alga-psa/jobs/lib/migrations/apply/orderedStagedBatches';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(() => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec('CREATE TABLE migration_staged_records (tenant TEXT, migration_job_id TEXT, entity_type TEXT, package_record_id TEXT, payload TEXT, PRIMARY KEY(tenant, migration_job_id, entity_type, package_record_id))');
  const insert = fixture.sqlite.prepare('INSERT INTO migration_staged_records VALUES (?, ?, ?, ?, ?)');
  for (const tenant of ['ours', 'foreign']) for (let i = 0; i < 1201; i++) {
    insert.run(tenant, 'job', 'ticket_comments', `comment-${String(i).padStart(4, '0')}`, JSON.stringify({
      // Parent IDs sort after their children: plain keyset paging is insufficient.
      parent_package_record_id: i < 1200 ? 'comment-1200' : null, body: 'body'.repeat(500),
    }));
  }
});
afterEach(async () => fixture.close());
const query = () => fixture.db('migration_staged_records').where({ tenant: 'ours', migration_job_id: 'job', entity_type: 'ticket_comments' });

it('loads bounded payload batches in dependency order, including replay after interruption', async () => {
  const queries: any[] = [];
  fixture.db.on('query', query => queries.push(query));
  const applied = new Set<string>();
  let resumed = 0;
  for (const interrupt of [true, false]) {
    for await (const batch of orderedStagedBatches(query(), ['parent_package_record_id'], 25, async () => false)) {
      expect(batch.length).toBeLessThanOrEqual(25);
      for (const row of batch) {
        expect(row.tenant).toBe('ours');
        const parent = JSON.parse(row.payload).parent_package_record_id;
        if (parent) expect(applied.has(parent)).toBe(true);
        if (applied.has(row.package_record_id)) resumed++;
        applied.add(row.package_record_id);
      }
      if (interrupt) break;
    }
  }
  expect(applied.size).toBe(1201);
  expect(resumed).toBe(1);
  for (const query of queries.filter(query => query.sql.startsWith('select'))) {
    expect(query.sql).toContain('limit');
    expect([25, 500]).toContain(query.bindings.at(-1));
  }
});

it('checks cancellation during graph construction, before returning any payload', async () => {
  let checks = 0;
  let batches = 0;
  for await (const _ of orderedStagedBatches(query(), ['parent_package_record_id'], 25, async () => ++checks === 2)) batches++;
  expect(checks).toBe(2);
  expect(batches).toBe(0);
});
