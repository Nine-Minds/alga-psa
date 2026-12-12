import {
  AMP_ADDITIVE_COLUMNS,
  AMP_ALLOWLISTED_TABLES,
  AMP_LIMITS,
  AMP_TABLE_COLUMNS,
  type AmpManifest,
  type AmpTable,
} from '@alga-psa/migration-spec';
import { closeSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openPackageDatabase, type SqliteDatabase } from './sqlite';
import { createAmpTemporaryDirectory } from './temporary';
import { extractZipEntry, readZipDirectory, ZipFormatError, type ZipEntry } from './zip';

export class AmpPackageStructureError extends Error {
  readonly code: 'AMP_INVALID_PACKAGE_STRUCTURE' | 'AMP_LIMIT_EXCEEDED' | 'AMP_HASH_MISMATCH';

  constructor(message: string, code: 'AMP_INVALID_PACKAGE_STRUCTURE' | 'AMP_LIMIT_EXCEEDED' | 'AMP_HASH_MISMATCH' = 'AMP_INVALID_PACKAGE_STRUCTURE') {
    super(message);
    this.code = code;
    this.name = 'AmpPackageStructureError';
  }
}

/**
 * Read-only access to an AMP package. All queries are parameterized SELECTs
 * over allowlisted tables and columns; nothing package-supplied is executed.
 */
export class AmpSqliteReader {
  private readonly db: SqliteDatabase;
  private readonly stagingDirectory?: string;
  private readonly attachmentFiles = new Map<string, string>();
  private readonly packagePath: string;

  constructor(path: string) {
    if (statSync(path).size > AMP_LIMITS.packageBytes) throw new AmpPackageStructureError('AMP compressed package limit exceeded', 'AMP_LIMIT_EXCEEDED');
    const magic = Buffer.alloc(4);
    const fd = openSync(path, 'r');
    try { readSync(fd, magic, 0, 4, 0); } finally { closeSync(fd); }
    if (magic.toString('hex') !== '504b0304') {
      throw new AmpPackageStructureError('AMP 2 packages must be ZIP archives containing data.sqlite');
    }
    const entries = this.directory(path);
    const names = new Set<string>();
    let declaredBytes = 0;
    for (const entry of entries) {
      const name = entry.name;
      if (entry.isDirectory) throw new AmpPackageStructureError(`AMP ZIP directories are not allowed: ${name}`);
      if (entry.flags & 0x1 || entry.flags & 0x40 || ![0, 8].includes(entry.method) || entry.isSymlink) {
        throw new AmpPackageStructureError(`Unsupported or unsafe AMP ZIP entry metadata: ${name}`);
      }
      if (names.has(name)) throw new AmpPackageStructureError(`Duplicate AMP ZIP entry: ${name}`);
      names.add(name);
      if (name.includes('\\') || name.startsWith('/') || name.split('/').some((part) => part === '.' || part === '..' || part.length === 0)) {
        throw new AmpPackageStructureError(`Unsafe AMP ZIP entry path: ${name}`);
      }
      if (name !== 'data.sqlite' && !/^attachments\/[a-f0-9]{2}\/[a-f0-9]{64}$/.test(name)) {
        throw new AmpPackageStructureError(`Unsupported AMP ZIP entry: ${name}`);
      }
      if (entry.size > (name === 'data.sqlite' ? AMP_LIMITS.packageBytes : AMP_LIMITS.attachmentBytes)) {
        throw new AmpPackageStructureError(`AMP ZIP entry declared size is invalid: ${name}`, 'AMP_LIMIT_EXCEEDED');
      }
      declaredBytes += entry.size;
      if (declaredBytes > AMP_LIMITS.packageBytes) throw new AmpPackageStructureError('AMP expanded package limit exceeded', 'AMP_LIMIT_EXCEEDED');
    }
    if (!names.has('data.sqlite')) throw new AmpPackageStructureError('AMP ZIP is missing data.sqlite');
    this.stagingDirectory = createAmpTemporaryDirectory('reader');
    this.packagePath = join(this.stagingDirectory, 'data.sqlite');
    try {
      // One entry at a time, each capped at its declared size; expanded bytes are counted as written.
      let actualExpandedBytes = 0;
      for (const entry of entries) {
        const isDatabase = entry.name === 'data.sqlite';
        const digest = isDatabase ? undefined : entry.name.split('/')[2];
        if (digest && digest.slice(0, 2) !== entry.name.split('/')[1]) {
          throw new AmpPackageStructureError(`AMP attachment path does not match its digest: ${entry.name}`, 'AMP_HASH_MISMATCH');
        }
        const destination = isDatabase ? this.packagePath : join(this.stagingDirectory, digest!);
        let extracted;
        try {
          extracted = extractZipEntry(path, entry, destination, { maxBytes: isDatabase ? AMP_LIMITS.packageBytes : AMP_LIMITS.attachmentBytes });
        } catch (error) {
          if (error instanceof ZipFormatError) {
            throw new AmpPackageStructureError(error.message, error.kind === 'limit' ? 'AMP_LIMIT_EXCEEDED' : error.kind === 'hash' ? 'AMP_HASH_MISMATCH' : 'AMP_INVALID_PACKAGE_STRUCTURE');
          }
          throw error;
        }
        actualExpandedBytes += extracted.size;
        if (actualExpandedBytes > AMP_LIMITS.packageBytes) throw new AmpPackageStructureError('AMP actual expanded package limit exceeded', 'AMP_LIMIT_EXCEEDED');
        if (digest) {
          if (extracted.sha256 !== digest) throw new AmpPackageStructureError(`AMP attachment content digest mismatch: ${digest}`, 'AMP_HASH_MISMATCH');
          this.attachmentFiles.set(digest, destination);
        }
      }
      this.db = openPackageDatabase(this.packagePath);
    } catch (error) {
      rmSync(this.stagingDirectory, { recursive: true, force: true });
      throw error;
    }
  }

  private directory(path: string): ZipEntry[] {
    try { return readZipDirectory(path, AMP_LIMITS.zipEntries); }
    catch (error) {
      if (error instanceof ZipFormatError) throw new AmpPackageStructureError(error.message, error.kind === 'limit' ? 'AMP_LIMIT_EXCEEDED' : 'AMP_INVALID_PACKAGE_STRUCTURE');
      throw error;
    }
  }

  attachmentPath(sha256: string): string | undefined { return this.attachmentFiles.get(sha256); }
  attachmentSize(sha256: string): number | undefined {
    const path = this.attachmentFiles.get(sha256);
    return path ? statSync(path).size : undefined;
  }
  attachmentDigests(): string[] { return [...this.attachmentFiles.keys()].sort(); }

  /** Names of every table present in the file, from sqlite_master. */
  tableNames(): string[] {
    const rows = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  /** @deprecated compatibility alias for the Phase 1 reader seam. */
  tables(): string[] { return this.tableNames(); }

  /** Any triggers or views present in the file. A conforming package has none. */
  forbiddenObjects(): Array<{ name: string; type: string }> {
    return this.db
      .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('trigger', 'view') ORDER BY name")
      .all() as Array<{ name: string; type: string }>;
  }

  /** @deprecated compatibility alias for the Phase 1 reader seam. */
  objects(): Array<{ name: string; type: string }> { return this.forbiddenObjects(); }

  /** Column names of a table in the file, via the pragma table-valued function. */
  columnNames(table: string): string[] {
    const rows = this.db
      .prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid')
      .all(table) as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  /** Every manifest row. A conforming package has exactly one. */
  manifestRows(): AmpManifest[] {
    this.assertAllowlisted('amp_manifest');
    return this.db.prepare('SELECT * FROM amp_manifest').all() as AmpManifest[];
  }

  /** @deprecated compatibility alias for the Phase 1 reader seam. */
  manifests(): AmpManifest[] { return this.manifestRows(); }

  rowCount(table: AmpTable): number {
    this.assertAllowlisted(table);
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
      count: number;
    };
    return Number(row.count);
  }

  /** One batch of rows, ordered by package_record_id for determinism. */
  readBatch(table: AmpTable, limit: number, offset: number): Record<string, unknown>[] {
    this.assertAllowlisted(table);
    // A package written before an additive column existed does not have it, so
    // select the intersection of the spec columns and the file's own columns.
    const additive = AMP_ADDITIVE_COLUMNS[table];
    const present = additive && additive.length > 0 ? new Set(this.columnNames(table)) : undefined;
    const columns = AMP_TABLE_COLUMNS[table]
      .filter(column => !present || !additive!.includes(column) || present.has(column))
      .map(column => `"${column}"`)
      .join(', ');
    return this.db
      .prepare(`SELECT ${columns} FROM ${table} ORDER BY package_record_id LIMIT ? OFFSET ?`)
      .all(limit, offset) as Record<string, unknown>[];
  }

  /** Iterate a table in bounded batches. */
  *readRows(table: AmpTable, batchSize = 1000): Generator<Record<string, unknown>> {
    this.assertAllowlisted(table);
    yield* this.db.prepare(`SELECT * FROM ${table} ORDER BY package_record_id`).iterate();
  }

  *readCanonicalRows(table: AmpTable): Generator<Record<string, unknown>> {
    this.assertAllowlisted(table);
    yield* this.db.prepare(`SELECT * FROM ${table} ORDER BY amp_sort_key(package_record_id)`).iterate();
  }

  /** Internal validation queries use spec-owned identifiers, never package SQL. */
  get validationDatabase(): SqliteDatabase { return this.db; }

  /** All rows of a table. Prefer readRows for large tables. */
  allRows(table: AmpTable): Record<string, unknown>[] {
    return [...this.readRows(table)];
  }

  /** @deprecated compatibility alias for the Phase 1 reader seam. */
  rows(table: AmpTable): Record<string, unknown>[] { return this.allRows(table); }

  close(): void {
    this.db.close();
    if (this.stagingDirectory) rmSync(this.stagingDirectory, { recursive: true, force: true });
  }

  private assertAllowlisted(table: string): asserts table is AmpTable {
    if (!(AMP_ALLOWLISTED_TABLES as readonly string[]).includes(table)) {
      throw new Error(`Table "${table}" is not an allowlisted AMP table`);
    }
  }
}
