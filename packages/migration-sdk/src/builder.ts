import {
  AMP_ALLOWLISTED_TABLES,
  tablesRequiringAmp23,
  tablesRequiringAmp27,
  tablesRequiringAmp28,
  columnsRequiringAmp28,
  tablesRequiringAmp29,
  columnsRequiringAmp29,
  tablesRequiringAmp210,
  columnsRequiringAmp210,
  tablesRequiringAmp211,
  columnsRequiringAmp211,
  tablesRequiringAmp212,
  columnsRequiringAmp212,
  tablesRequiringAmp213,
  columnsRequiringAmp213,
  tablesRequiringAmp214,
  columnsRequiringAmp215,
  columnsRequiringAmp216,
  columnsRequiringAmp217,
  columnsRequiringAmp218,
  columnsRequiringAmp219,
  columnsRequiringAmp220,
  AMP_SCHEMA_SQL,
  AMP_TABLE_COLUMNS,
  AMP_LIMITS,
  type AmpManifest,
  type AmpPackageRows,
  type AmpTable,
} from '@alga-psa/migration-spec';
import { createHash } from 'node:crypto';
import { rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openWritableDatabase } from './sqlite';
import { streamingContentSha256 } from './hash';
import { createAmpTemporaryDirectory } from './temporary';
import { ZipFileWriter } from './zip';

export type AmpManifestInput = Omit<AmpManifest, 'content_sha256'>;

export interface AmpAttachmentInput { sha256: string; size: number; filePath: string }

/** A package whose rows are written and whose seal is not: plain data, so another thread can finish it. */
export interface AmpStagedPackage { directory: string; manifest: AmpManifestInput }

export function canonicalAttachmentsSha256(rows: readonly { sha256: string; size: number }[]): string {
  const unique = new Map<string, number>();
  for (const row of rows) {
    const prior = unique.get(row.sha256);
    if (prior !== undefined && prior !== row.size) throw new Error('Duplicate attachment digest has conflicting sizes');
    unique.set(row.sha256, row.size);
  }
  const canonical = [...unique.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([sha, size]) => `${sha}\t${size}\n`).join('');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Produce a conforming AMP package file. Table and column names come only
 * from the spec allowlists — caller data supplies values, never identifiers.
 */
export class AmpPackageBuilder {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  private staging?: string;
  private db?: ReturnType<typeof openWritableDatabase>;
  private manifest?: AmpManifestInput;

  /** Trusted producer scratch database; TEMP tables never enter the package. */
  get stagingDatabase(): ReturnType<typeof openWritableDatabase> {
    if (!this.db) throw new Error('Call begin before writing rows');
    return this.db;
  }

  begin(manifest: AmpManifestInput): this {
    if (this.db) throw new Error('Package builder is already open');
    this.staging = createAmpTemporaryDirectory('package');
    this.manifest = manifest;
    try {
      this.db = openWritableDatabase(join(this.staging, 'data.sqlite'));
      // Ephemeral staging file discarded once packed into the ZIP: skip disk
      // journal/sync barriers while rows stream in.
      this.db.exec('PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF;');
      this.db.exec(AMP_SCHEMA_SQL);
      return this;
    } catch (error) { this.abort(); throw error; }
  }

  appendRows(table: AmpTable, rows: readonly Record<string, unknown>[]): void {
    if (!(AMP_ALLOWLISTED_TABLES as readonly string[]).includes(table) || table === 'amp_manifest') {
      throw new Error(`Cannot write non-allowlisted table "${table}" into an AMP package`);
    }
    const db = this.stagingDatabase;
    db.exec('BEGIN');
    try {
      for (const row of rows) this.insertRow(db, table, row);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  write(manifest: AmpManifestInput, rows: AmpPackageRows, attachments: readonly AmpAttachmentInput[] = []): AmpManifest {
    this.begin(manifest);
    try {
      for (const [table, values] of Object.entries(rows)) this.appendRows(table as AmpTable, values as Record<string, unknown>[] ?? []);
      return this.finalize(attachments);
    } finally { this.abort(); }
  }

  /** Give up the written rows without sealing them. The receiver owns the directory. */
  detach(): AmpStagedPackage {
    this.stagingDatabase.close();
    const staged = { directory: this.staging!, manifest: this.manifest! };
    this.db = undefined;
    this.staging = undefined;
    return staged;
  }

  /** Continue a detached package, typically in a thread that may block while it seals. */
  static attach(path: string, staged: AmpStagedPackage): AmpPackageBuilder {
    const builder = new AmpPackageBuilder(path);
    builder.staging = staged.directory;
    builder.manifest = staged.manifest;
    builder.db = openWritableDatabase(join(staged.directory, 'data.sqlite'));
    return builder;
  }

  abort(): void {
    this.db?.close();
    this.db = undefined;
    if (this.staging) rmSync(this.staging, { recursive: true, force: true });
    this.staging = undefined;
  }

  finalize(attachments: readonly AmpAttachmentInput[] = []): AmpManifest {
    const db = this.stagingDatabase;
    const databasePath = join(this.staging!, 'data.sqlite');
    try {
      // A flag is never null, so a package of an older minor holds `false` where it has nothing to say. Only a set flag
      // needs the newer minor; an unset one is cleared now, because the content hash must not cover a column the package drops.
      const flagged = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      for (const { name: table } of flagged) for (const column of columnsRequiringAmp217(this.manifest!.format_version, table)) {
        if (db.prepare(`SELECT 1 FROM ${table} WHERE "${column}" = 1 LIMIT 1`).get()) {
          throw new Error(`Column "${table}.${column}" requires AMP 2.17.0 or later.`);
        }
        db.exec(`UPDATE ${table} SET "${column}" = NULL`);
      }
      // Likewise an anchor is never null: `assignment` is what an older minor means by leaving it out. Only another anchor needs 2.20.
      for (const { name: table } of flagged) for (const column of columnsRequiringAmp220(this.manifest!.format_version, table)) {
        if (db.prepare(`SELECT 1 FROM ${table} WHERE "${column}" IS NOT NULL AND "${column}" <> 'assignment' LIMIT 1`).get()) {
          throw new Error(`Column "${table}.${column}" requires AMP 2.20.0 or later.`);
        }
        db.exec(`UPDATE ${table} SET "${column}" = NULL`);
      }
      // Ordinary attachments and protected files share the blob store, so one index covers both.
      const attachmentRows = db.prepare(`SELECT sha256, MIN(size) AS size, MAX(size) AS max_size FROM (
        SELECT sha256, size FROM attachments UNION ALL SELECT sha256, size FROM protected_files) GROUP BY sha256 ORDER BY sha256`);
      const indexed = new Map<string, number>();
      // Distinct blobs are bounded by the ZIP entry ceiling, even when many
      // records share a blob. Do not collect the ownership rows.
      for (const row of attachmentRows.iterate()) {
        if (row.size !== row.max_size) throw new Error('AMP attachment index declares conflicting sizes');
        if (indexed.size >= AMP_LIMITS.zipEntries) throw new Error('AMP package limits exceeded');
        indexed.set(String(row.sha256), Number(row.size));
      }
      const completedManifest: AmpManifest = {
        ...this.manifest!,
        content_sha256: streamingContentSha256(table => db.prepare(`SELECT * FROM ${table} ORDER BY amp_sort_key(package_record_id)`).iterate()),
        attachments_sha256: canonicalAttachmentsSha256([...indexed].map(([sha256, size]) => ({ sha256, size }))),
      };
      // Empty tables contribute nothing to the content hash. Never discard populated ones.
      for (const [minimum, tables] of [
        ['2.3.0', tablesRequiringAmp23(completedManifest.format_version)],
        ['2.7.0', tablesRequiringAmp27(completedManifest.format_version)],
        ['2.8.0', tablesRequiringAmp28(completedManifest.format_version)],
        ['2.9.0', tablesRequiringAmp29(completedManifest.format_version)],
        ['2.10.0', tablesRequiringAmp210(completedManifest.format_version)],
        ['2.11.0', tablesRequiringAmp211(completedManifest.format_version)],
        ['2.12.0', tablesRequiringAmp212(completedManifest.format_version)],
        ['2.13.0', tablesRequiringAmp213(completedManifest.format_version)],
        ['2.14.0', tablesRequiringAmp214(completedManifest.format_version)],
      ] as const) {
        for (const table of tables) {
          if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) {
            throw new Error(`Table "${table}" requires AMP ${minimum} or later.`);
          }
          db.exec(`DROP TABLE ${table}`);
        }
      }
      // An older reader checks the column set of a table exactly.
      const present = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      for (const [minimum, columnsRequiring] of [['2.8.0', columnsRequiringAmp28], ['2.9.0', columnsRequiringAmp29], ['2.10.0', columnsRequiringAmp210], ['2.11.0', columnsRequiringAmp211], ['2.12.0', columnsRequiringAmp212], ['2.13.0', columnsRequiringAmp213], ['2.15.0', columnsRequiringAmp215], ['2.16.0', columnsRequiringAmp216], ['2.17.0', columnsRequiringAmp217], ['2.18.0', columnsRequiringAmp218], ['2.19.0', columnsRequiringAmp219], ['2.20.0', columnsRequiringAmp220]] as const) {
        for (const { name: table } of present) for (const column of columnsRequiring(completedManifest.format_version, table)) {
          if (db.prepare(`SELECT 1 FROM ${table} WHERE "${column}" IS NOT NULL LIMIT 1`).get()) {
            throw new Error(`Column "${table}.${column}" requires AMP ${minimum} or later.`);
          }
          db.exec(`ALTER TABLE ${table} DROP COLUMN "${column}"`);
        }
      }
      this.insertRow(db, 'amp_manifest', completedManifest as unknown as Record<string, unknown>);
      db.close();
      this.db = undefined;
      rmSync(this.path, { force: true });
      const writer = new ZipFileWriter(this.path);
      let finished = false;
      try {
        const byDigest = new Map<string, AmpAttachmentInput>();
        // The database is copied in fixed chunks; each attachment is read, verified and compressed alone.
        let expanded = writer.addFile('data.sqlite', databasePath, 'store').size;
        if (expanded > AMP_LIMITS.packageBytes) throw new Error('AMP package limits exceeded');
        for (const attachment of attachments) {
          if (!/^[a-f0-9]{64}$/.test(attachment.sha256) || !Number.isSafeInteger(attachment.size) || attachment.size < 0 || attachment.size > AMP_LIMITS.attachmentBytes) {
            throw new Error('Invalid AMP attachment digest or size');
          }
          if (statSync(attachment.filePath).size !== attachment.size) throw new Error('AMP attachment bytes do not match their declared digest and size');
          const prior = byDigest.get(attachment.sha256);
          if (prior && prior.size !== attachment.size) throw new Error('Duplicate attachment digest has conflicting sizes');
          if (prior) continue;
          if (writer.entryCount >= AMP_LIMITS.zipEntries) throw new Error('AMP package limits exceeded');
          const written = writer.addFile(`attachments/${attachment.sha256.slice(0, 2)}/${attachment.sha256}`, attachment.filePath, 'deflate');
          if (written.size !== attachment.size || written.sha256 !== attachment.sha256) throw new Error('AMP attachment bytes do not match their declared digest and size');
          byDigest.set(attachment.sha256, attachment);
          expanded += written.size;
          if (expanded > AMP_LIMITS.packageBytes) throw new Error('AMP package limits exceeded');
        }
        if (indexed.size !== byDigest.size || [...indexed].some(([sha, size]) => byDigest.get(sha)?.size !== size)) {
          throw new Error('AMP attachment index and ZIP content do not match');
        }
        writer.finish();
        finished = true;
        if (statSync(this.path).size > AMP_LIMITS.packageBytes) throw new Error('AMP compressed package limit exceeded');
      } catch (error) {
        if (!finished) writer.abort();
        rmSync(this.path, { force: true });
        throw error;
      }
      return completedManifest;
    } finally {
      this.abort();
    }
  }

  private insertRow(
    db: ReturnType<typeof openWritableDatabase>,
    table: AmpTable,
    row: Record<string, unknown>
  ): void {
    const allowedColumns = AMP_TABLE_COLUMNS[table];
    for (const column of Object.keys(row)) {
      if (!allowedColumns.includes(column)) {
        throw new Error(`Column "${column}" is not allowlisted for AMP table "${table}"`);
      }
    }
    const columns = allowedColumns.filter((column) => row[column] !== undefined);
    const placeholders = columns.map(() => '?').join(', ');
    const statement = db.prepare(
      `INSERT INTO ${table} (${columns.map(column => `"${column}"`).join(', ')}) VALUES (${placeholders})`
    );
    statement.run(...columns.map((column) => row[column] ?? null));
  }
}
