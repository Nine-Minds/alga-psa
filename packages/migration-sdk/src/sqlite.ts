/**
 * Narrow seam over Node's built-in `node:sqlite`. Everything else in the SDK
 * and the server goes through this module so the runtime can be swapped
 * without touching the reader, validator, stager, or planner.
 *
 * `node:sqlite` is still experimental; only `DatabaseSync` with prepared
 * statements is used, and packages are always opened with
 * `readOnly: true, allowExtension: false`.
 */

export interface SqliteStatement {
  iterate(...params: unknown[]): Iterable<Record<string, unknown>>;
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

export interface SqliteDatabase {
  function(name: string, options: { deterministic: boolean }, fn: (...args: any[]) => any): void;
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean; allowExtension?: boolean }
  ) => SqliteDatabase;
}

function loadNodeSqlite(): NodeSqliteModule {
  // `process.getBuiltinModule` (Node >= 22.3) resolves the builtin at runtime
  // without a static `require`/`import` specifier, so bundlers (Turbopack /
  // webpack) leave it alone instead of rewriting it into a broken external
  // reference when this seam is bundled into a Next.js server route.
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) {
    throw new Error('node:sqlite is unavailable in this runtime (Node >= 22.3 required)');
  }
  return sqlite as unknown as NodeSqliteModule;
}

/** Open an untrusted package: read-only, extensions disabled. */
export function openPackageDatabase(path: string): SqliteDatabase {
  const { DatabaseSync } = loadNodeSqlite();
  return configure(new DatabaseSync(path, { readOnly: true, allowExtension: false }));
}

/** Open a writable database for package *production* (trusted output path). */
export function openWritableDatabase(path: string): SqliteDatabase {
  const { DatabaseSync } = loadNodeSqlite();
  return configure(new DatabaseSync(path, { allowExtension: false }));
}

function configure(db: SqliteDatabase): SqliteDatabase {
  // SQLite spills sorts and temporary lookup tables to disk, not the JS heap.
  db.exec('PRAGMA temp_store=FILE; PRAGMA cache_size=-8192; PRAGMA temp.cache_size=-8192;');
  // JS string comparison sorts UTF-16 code units, unlike SQLite UTF-8 BINARY.
  db.function('amp_sort_key', { deterministic: true }, value => Buffer.from(String(value), 'utf16le').swap16());
  return db;
}
