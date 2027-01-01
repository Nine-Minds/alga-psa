import { AMP_ENTITY_TABLES, AMP_TABLE_COLUMNS, type AmpEntityType } from '@alga-psa/migration-spec';
import type { SqliteDatabase } from './sqlite';

/** Disk-backed Kahn queue. Only a requested batch of IDs crosses into JS.
 * The caller owns the database and must close/drop this scratch state. */
export class SqliteRecordOrder {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
    db.exec(`
      CREATE TEMP TABLE amp_order_nodes (ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE);
      CREATE TEMP TABLE amp_order_edges (child TEXT, parent TEXT, PRIMARY KEY(parent, child)) WITHOUT ROWID;
      CREATE INDEX amp_order_child ON amp_order_edges(child);
      CREATE TEMP TABLE amp_order_ready (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE);
      CREATE TEMP TABLE amp_order_batch (sequence INTEGER PRIMARY KEY, id TEXT UNIQUE);
      CREATE TEMP TABLE amp_order_children (id TEXT PRIMARY KEY, last_parent INTEGER) WITHOUT ROWID;
    `);
  }

  append(rows: Iterable<{ id: string; parents: string[] }>): void {
    const node = this.db.prepare('INSERT INTO amp_order_nodes(id) VALUES (?)');
    const edge = this.db.prepare('INSERT OR IGNORE INTO amp_order_edges VALUES (?, ?)');
    this.db.exec('SAVEPOINT amp_order_append');
    try {
      for (const row of rows) {
        node.run(row.id);
        for (const parent of row.parents) edge.run(row.id, parent);
      }
      this.db.exec('RELEASE amp_order_append');
    } catch (error) {
      this.db.exec('ROLLBACK TO amp_order_append; RELEASE amp_order_append');
      throw error;
    }
  }

  /** Table and columns come from the validated AMP allowlist, never input SQL. */
  appendTable(table: AmpEntityType, columns: readonly string[]): void {
    if (!AMP_ENTITY_TABLES.includes(table) || columns.some(column => !(AMP_TABLE_COLUMNS[table] as readonly string[]).includes(column))) {
      throw new Error('Invalid AMP ordering table or column');
    }
    for (const column of columns) this.db.exec(`INSERT OR IGNORE INTO amp_order_edges
      SELECT package_record_id, "${column}" FROM "${table}" WHERE typeof(package_record_id) = 'text' AND "${column}" IS NOT NULL`);
    // Cycle validation needs only nodes that participate in an edge. Most
    // comment exports have no replies, so avoid queuing millions of roots.
    if (this.db.prepare('SELECT 1 FROM amp_order_edges LIMIT 1').get()) {
      this.db.exec(`INSERT OR IGNORE INTO amp_order_nodes(id) SELECT package_record_id FROM "${table}"
        WHERE typeof(package_record_id) = 'text' AND package_record_id IN
          (SELECT child FROM amp_order_edges UNION SELECT parent FROM amp_order_edges)
        ORDER BY package_record_id`);
    }
  }

  begin(): void {
    // Missing references are diagnosed separately, as in orderAmpRecords.
    this.db.exec(`DELETE FROM amp_order_edges WHERE NOT EXISTS (SELECT 1 FROM amp_order_nodes WHERE id = parent);
      INSERT INTO amp_order_ready(id) SELECT id FROM amp_order_nodes n
      WHERE NOT EXISTS (SELECT 1 FROM amp_order_edges WHERE child = n.id) ORDER BY amp_sort_key(id)`);
  }

  take(size: number): string[] {
    this.db.prepare('INSERT INTO amp_order_batch SELECT * FROM amp_order_ready ORDER BY sequence LIMIT ?').run(size);
    const batch = this.db.prepare('SELECT id FROM amp_order_batch ORDER BY sequence').all() as { id: string }[];
    if (!batch.length) {
      if (this.db.prepare('SELECT 1 FROM amp_order_edges LIMIT 1').get()) throw new Error('AMP self-reference cycle');
      return [];
    }
    // Enqueue newly ready children in FIFO parent order, then source order.
    // All graph updates are set operations, including wide fan-out graphs.
    // CROSS JOIN fixes the tiny batch as the outer loop; otherwise SQLite can
    // scan every remaining edge per batch to satisfy GROUP BY child.
    this.db.exec(`INSERT INTO amp_order_children
        SELECT child, MAX(b.sequence) FROM amp_order_batch b CROSS JOIN amp_order_edges e ON e.parent = b.id GROUP BY child;
      DELETE FROM amp_order_edges WHERE parent IN (SELECT id FROM amp_order_batch);
      DELETE FROM amp_order_ready WHERE sequence IN (SELECT sequence FROM amp_order_batch);
      INSERT INTO amp_order_ready(id) SELECT c.id FROM amp_order_children c JOIN amp_order_nodes n ON n.id = c.id
        WHERE NOT EXISTS (SELECT 1 FROM amp_order_edges WHERE child = c.id) ORDER BY c.last_parent, n.ordinal;
      DELETE FROM amp_order_batch; DELETE FROM amp_order_children;`);
    return batch.map(row => row.id);
  }

  close(): void {
    this.db.exec('DROP TABLE amp_order_children; DROP TABLE amp_order_batch; DROP TABLE amp_order_ready; DROP TABLE amp_order_edges; DROP TABLE amp_order_nodes');
  }
}
