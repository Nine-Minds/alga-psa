import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { orderAmpRecords } from '@alga-psa/migration-spec';
import { openWritableDatabase, SqliteRecordOrder } from '../src/index';

describe('bounded disk record ordering', () => {
  it('loads and orders records through the conversion worker source loader', async () => {
    // Vitest transpiles parameter properties; the production loader only strips
    // types. Exercise the SDK source graph in plain Node to catch that mismatch.
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--import', new URL('../../migration-connectors/worker/registerSourceLoader.mjs', import.meta.url).href,
      '--input-type=module', '-e', `
        import { openWritableDatabase, SqliteRecordOrder } from '@alga-psa/migration-sdk';
        const db = openWritableDatabase(':memory:');
        try {
          const order = new SqliteRecordOrder(db);
          order.append([{ id: 'child', parents: ['parent'] }, { id: 'parent', parents: [] }]);
          order.begin();
          console.log(JSON.stringify([order.take(1), order.take(1), order.take(1)]));
          order.close();
        } finally { db.close(); }
      `,
    ], { cwd: new URL('..', import.meta.url), env: { ...process.env, NODE_OPTIONS: '' } });
    expect(JSON.parse(stdout.trim())).toEqual([['parent'], ['child'], []]);
  });

  it('matches FIFO parent-before-child ordering for multi-parent graphs at every batch size', () => {
    const rows = Array.from({ length: 1200 }, (_, i) => ({
      package_record_id: `id-${String(i).padStart(4, '0')}`,
      parent: i > 600 ? `id-${String(i - 600).padStart(4, '0')}` : null,
      other: i > 900 ? `id-${String(i - 900).padStart(4, '0')}` : 'external',
    })).reverse();
    const expected = orderAmpRecords(rows, ['parent', 'other']).map(row => row.package_record_id);
    for (const size of [1, 25, 500]) {
      const db = openWritableDatabase(':memory:');
      try {
        const order = new SqliteRecordOrder(db);
        order.append(rows.map(row => ({ id: row.package_record_id, parents: [row.parent, row.other].filter(Boolean) as string[] })));
        order.begin();
        const actual: string[] = [];
        for (;;) {
          const batch = order.take(size);
          expect(batch.length).toBeLessThanOrEqual(size);
          if (!batch.length) break;
          actual.push(...batch);
        }
        expect(actual).toEqual(expected);
        order.close();
      } finally { db.close(); }
    }
  });

  it('probes edges by each batch parent instead of rescanning the remaining graph', () => {
    const db = openWritableDatabase(':memory:');
    try {
      const order = new SqliteRecordOrder(db);
      order.append([{ id: 'root', parents: [] }, { id: 'child', parents: ['root'] }]);
      order.begin();
      const exec = vi.spyOn(db, 'exec');
      order.take(25);
      const statement = exec.mock.calls.map(([sql]) => sql).join(';').match(/SELECT child, MAX\(b.sequence\)[^;]+/)![0];
      const plan = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all());
      expect(plan).toContain('SEARCH e USING PRIMARY KEY (parent=?)');
      expect(plan).not.toContain('SCAN e');
      exec.mockRestore();
      order.close();
    } finally { db.close(); }
  });

  it('handles long chains, repeated edges, and rejects cycles', () => {
    const db = openWritableDatabase(':memory:');
    try {
      const order = new SqliteRecordOrder(db);
      order.append(Array.from({ length: 2000 }, (_, i) => ({ id: String(i), parents: i ? [String(i - 1), String(i - 1)] : [] })));
      order.begin();
      for (let i = 0; i < 2000; i++) expect(order.take(500)).toEqual([String(i)]);
      expect(order.take(500)).toEqual([]);
      order.close();
      const cyclic = new SqliteRecordOrder(db);
      cyclic.append([{ id: 'a', parents: ['b'] }, { id: 'b', parents: ['a'] }]);
      cyclic.begin();
      expect(() => cyclic.take(25)).toThrow('AMP self-reference cycle');
      cyclic.close();
    } finally { db.close(); }
  });
});
