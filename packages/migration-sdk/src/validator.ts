import { SqliteRecordOrder } from './recordOrder';
import { createHash } from 'node:crypto';
import { rewriteAmpContent } from './content';
import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import {
  AMP_ADDITIVE_COLUMNS,
  AMP_ALLOWLISTED_TABLES,
  AMP_AUXILIARY_TABLES,
  AMP_CHECKOUT_HOLDER_KINDS,
  AMP_CHECKOUT_ITEM_KINDS,
  AMP_DIAGNOSTIC_SEVERITIES,
  AMP_ENTITY_REFERENCES,
  AMP_POLYMORPHIC_REFERENCES,
  AMP_ENTITY_TABLES,
  AMP_CONTENT_COLUMNS,
  AMP_28_TABLES,
  AMP_29_TABLES,
  AMP_211_TABLES,
  AMP_212_TABLES,
  AMP_SOURCE_REFERENCES,
  ampContentFields,
  parseAmpContentUri,
  AMP_WORKSPACE_TABLES,
  workspaceFields,
  AMP_LIMITS,
  AMP_TABLE_COLUMNS,
  isSupportedFormatVersion,
  tablesRequiringAmp23,
  tablesRequiringAmp27,
  tablesRequiringAmp28,
  tablesRequiringAmp29,
  tablesRequiringAmp210,
  tablesRequiringAmp211,
  tablesRequiringAmp212,
  tablesRequiringAmp213,
  tablesRequiringAmp214,
  AMP_DOCUMENT_AUDIENCES,
  AMP_PROTECTED_FILE_AUDIENCES,
  AMP_PROTECTED_FILE_ID_PREFIX,
  unsupportedVersionReason,
  type AmpEntityType,
  type AmpErrorCode,
  type AmpLimits,
  type AmpManifest,
  type AmpTable,
} from '@alga-psa/migration-spec';
import { AmpSqliteReader, AmpPackageStructureError } from './reader';
import { streamingContentSha256 } from './hash';

export interface AmpDiagnostic {
  code: AmpErrorCode;
  /** Specific rule for localized clients. Keep message readable for CLI consumers. */
  messageCode?: string;
  message: string;
  table?: string;
  recordId?: string;
  field?: string;
}

export interface AmpValidationResult {
  valid: boolean;
  diagnostics: AmpDiagnostic[];
  /** Total findings, including those omitted from the bounded sample. */
  diagnosticCount: number;
  manifest?: AmpManifest;
  rowCounts: Partial<Record<AmpTable, number>>;
}

const AMP_ZIP_HEADER = '504b0304';
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// PostgreSQL rejects impossible dates that JavaScript rolls into the next month.
function isCalendarDate(value: string): boolean {
  const date = new Date(value);
  return date.getUTCFullYear() > 0 && date.toISOString().slice(0, 10) === value;
}

function isTimeEntryTimestamp(value: unknown): value is string {
  return typeof value === 'string' && RFC3339_UTC.test(value) && isCalendarDate(value.slice(0, 10))
    && value.slice(11, 13) <= '23' && Number.isFinite(Date.parse(value));
}

const ENTITY_TIMESTAMP_COLUMNS = [
  'created_at',
  'updated_at',
  'closed_at',
  'scheduled_at',
  'published_at',
  'checked_out_at',
  'expected_checkin_at',
  'checked_in_at',
];
// Workspace schedules also use starts_at and ends_at for local clock times.
const TIME_ENTRY_TIMESTAMP_COLUMNS = [...ENTITY_TIMESTAMP_COLUMNS, 'starts_at', 'ends_at'];
const ENTITY_DATE_COLUMNS = ['purchase_date', 'warranty_ends_on', 'expiration_date', 'termination_date'];
// Workspace tables also have starts_on and ends_on, but workspaceFields already validates them.
const CONTRACT_DATE_COLUMNS = [...ENTITY_DATE_COLUMNS, 'starts_on', 'ends_on'];
/** Textual kinds: a required one must be a non-empty string. */
const TEXTUAL_KINDS = ['text', 'reference', 'currency', 'json', 'date', 'timestamp'];

const ENTITY_REQUIRED_TEXT: Record<AmpEntityType, readonly string[]> = {
  ...Object.fromEntries(AMP_WORKSPACE_TABLES.map(table => [table, Object.entries(workspaceFields(table)).filter(([, f]) => f.required && TEXTUAL_KINDS.includes(f.kind)).map(([column]) => column)])) as Record<(typeof AMP_WORKSPACE_TABLES)[number], string[]>,
  organizations: ['name'],
  locations: ['organization_package_record_id', 'name'],
  contacts: [],
  tickets: ['title'],
  ticket_comments: ['ticket_package_record_id', 'body'],
  assets: ['name'],
  contracts: ['organization_package_record_id', 'name'],
  time_entries: ['ticket_package_record_id', 'starts_at'],
  products: ['name'],
  services: ['name'],
  catalog_prices: [],
  vendor_products: ['vendor_name'],
  checkouts: ['item_kind', 'item_package_record_id', 'holder_kind', 'checked_out_at'],
  licenses: ['name'],
  stock_locations: ['name'],
  product_stock: ['product_package_record_id', 'stock_location_package_record_id', 'stock_role'],
};

/** Integer columns: value must be a safe integer within [min, max] (or null). */
const ENTITY_INTEGER_COLUMNS: Record<string, { min: number; max: number }> = {
  billable: { min: 0, max: 1 },
  price_minor: { min: 0, max: Number.MAX_SAFE_INTEGER },
  cost_minor: { min: 0, max: Number.MAX_SAFE_INTEGER },
  unit_cost_minor: { min: 0, max: Number.MAX_SAFE_INTEGER },
  rate_minor: { min: 0, max: Number.MAX_SAFE_INTEGER },
  lead_time_days: { min: 0, max: 3650 },
  quantity: { min: 1, max: 1_000_000 },
  is_active: { min: 0, max: 1 },
  is_preferred: { min: 0, max: 1 },
  is_internal: { min: 0, max: 1 },
  is_open: { min: 0, max: 1 },
  seats: { min: 1, max: 1_000_000 },
  purchase_cost_minor: { min: 0, max: Number.MAX_SAFE_INTEGER },
  quantity_on_hand: { min: 0, max: 1_000_000_000 },
  reassignable: { min: 0, max: 1 },
};
const ENTITY_CURRENCY_COLUMNS = ['price_currency', 'cost_currency', 'currency', 'purchase_cost_currency'];
const CURRENCY_CODE = /^[A-Z]{3}$/;

function readHeader(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(16);
    const bytesRead = readSync(fd, buffer, 0, 16, 0);
    return buffer.subarray(0, bytesRead).toString('latin1');
  } finally {
    closeSync(fd);
  }
}

function jsonDepth(value: unknown): number {
  if (Array.isArray(value)) {
    return 1 + value.reduce<number>((max, item) => Math.max(max, jsonDepth(item)), 0);
  }
  if (value !== null && typeof value === 'object') {
    return (
      1 +
      Object.values(value as Record<string, unknown>).reduce<number>(
        (max, item) => Math.max(max, jsonDepth(item)),
        0
      )
    );
  }
  return 0;
}

/**
 * Full structural + semantic validation of an AMP package file.
 * Enforces: SQLite header, size and row limits, table/column allowlists,
 * forbidden objects, manifest shape and version, value rules, per-table
 * record-id uniqueness, relationship resolution, and the canonical hash.
 */
export function validateAmpPackage(
  path: string,
  limits: AmpLimits = AMP_LIMITS
): AmpValidationResult {
  const diagnostics: AmpDiagnostic[] = [];
  // Untrusted packages can contain millions of invalid values. Keep a stable
  // prefix of findings without letting diagnostics defeat streaming.
  let diagnosticCount = 0;
  Object.defineProperty(diagnostics, 'push', { value: (...items: AmpDiagnostic[]) => {
    diagnosticCount += items.length;
    Array.prototype.push.apply(diagnostics, items.slice(0, Math.max(0, 500 - diagnostics.length)));
    return diagnosticCount;
  } });
  const rowCounts: Partial<Record<AmpTable, number>> = {};

  if (!existsSync(path)) {
    return {
      valid: false,
      diagnostics: [{ code: 'AMP_FILE_NOT_FOUND', message: `No file at ${path}.` }],
      diagnosticCount: 1,
      rowCounts,
    };
  }

  const sizeBytes = statSync(path).size;
  if (sizeBytes > limits.packageBytes) {
    diagnostics.push({
      code: 'AMP_LIMIT_EXCEEDED',
      message: `Package is ${sizeBytes} bytes; the limit is ${limits.packageBytes}.`,
    });
  }

  if (Buffer.from(readHeader(path), 'latin1').subarray(0, 4).toString('hex') !== AMP_ZIP_HEADER) {
    diagnostics.push({ code: 'AMP_NOT_SQLITE', message: 'AMP 2 package is not a ZIP archive.' });
    return { valid: false, diagnostics, diagnosticCount, rowCounts };
  }

  let reader: AmpSqliteReader;
  try {
    reader = new AmpSqliteReader(path);
  } catch (error) {
    diagnostics.push({
      code: error instanceof AmpPackageStructureError ? error.code : 'AMP_NOT_SQLITE',
      message: error instanceof AmpPackageStructureError
        ? (error as Error).message
        : `SQLite could not open data.sqlite read-only: ${(error as Error).message}`,
    });
    return { valid: false, diagnostics, diagnosticCount, rowCounts };
  }

  try {
    const presentTables = reader.tableNames();

    for (const object of reader.forbiddenObjects()) {
      diagnostics.push({
        code: 'AMP_FORBIDDEN_SQLITE_OBJECT',
        message: `Forbidden SQLite ${object.type} "${object.name}".`,
      });
    }

    for (const table of AMP_ALLOWLISTED_TABLES) {
      if (!presentTables.includes(table)) {
        continue;
      }
      const actual = [...reader.columnNames(table)].sort();
      // A column added by a later minor version is legitimately absent from a
      // package an older producer wrote; everything else must match exactly.
      const additive = new Set(AMP_ADDITIVE_COLUMNS[table] ?? []);
      const expected = [...AMP_TABLE_COLUMNS[table]]
        .filter((column) => !additive.has(column) || actual.includes(column))
        .sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        diagnostics.push({
          code: 'AMP_SCHEMA_MISMATCH',
          message: `Table "${table}" columns [${actual.join(', ')}] do not match the AMP 2 column set.`,
          table,
        });
      }
    }

    // Check the manifest before reporting unknown tables so a newer minor
    // version explains why this consumer cannot read an additive table.
    let manifest: AmpManifest | undefined;
    if (!presentTables.includes('amp_manifest')) {
      diagnostics.push({ code: 'AMP_INVALID_MANIFEST', message: 'amp_manifest table is missing.' });
    } else if (!diagnostics.some(d => d.code === 'AMP_SCHEMA_MISMATCH' && d.table === 'amp_manifest')) {
      const manifestRows = reader.manifestRows();
      if (manifestRows.length !== 1) {
        diagnostics.push({
          code: 'AMP_INVALID_MANIFEST',
          message: `amp_manifest must contain exactly one row; found ${manifestRows.length}.`,
        });
      }
      manifest = manifestRows[0];
      if (manifest) {
        for (const field of [
          'format_version',
          'package_id',
          'created_at',
          'producer_name',
          'producer_version',
          'source_system',
          'content_sha256',
          'attachments_sha256',
        ] as const) {
          if (typeof manifest[field] !== 'string' || manifest[field].length === 0) {
            diagnostics.push({
              code: 'AMP_INVALID_MANIFEST',
              message: `Manifest field "${field}" is missing or empty.`,
              field,
            });
          }
        }
        if (
          typeof manifest.format_version === 'string' &&
          !isSupportedFormatVersion(manifest.format_version)
        ) {
          diagnostics.push({
            code: 'AMP_UNSUPPORTED_VERSION',
            message: unsupportedVersionReason(manifest.format_version),
            field: 'format_version',
          });
        } else if (typeof manifest.format_version === 'string') {
          for (const [minimum, messageCode, tables] of [
            ['2.3.0', 'AMP_23_REQUIRED', tablesRequiringAmp23(manifest.format_version)],
            ['2.7.0', 'AMP_27_REQUIRED', tablesRequiringAmp27(manifest.format_version)],
            ['2.8.0', 'AMP_28_REQUIRED', tablesRequiringAmp28(manifest.format_version)],
            ['2.9.0', 'AMP_29_REQUIRED', tablesRequiringAmp29(manifest.format_version)],
            ['2.10.0', 'AMP_210_REQUIRED', tablesRequiringAmp210(manifest.format_version)],
            ['2.11.0', 'AMP_211_REQUIRED', tablesRequiringAmp211(manifest.format_version)],
            ['2.12.0', 'AMP_212_REQUIRED', tablesRequiringAmp212(manifest.format_version)],
            ['2.13.0', 'AMP_213_REQUIRED', tablesRequiringAmp213(manifest.format_version)],
            ['2.14.0', 'AMP_214_REQUIRED', tablesRequiringAmp214(manifest.format_version)],
          ] as const) {
            for (const table of tables) {
              if (presentTables.includes(table)) diagnostics.push({
                code: 'AMP_INVALID_MANIFEST',
                messageCode,
                message: `Table "${table}" requires AMP ${minimum} or later.`,
                field: 'format_version',
                table,
              });
            }
          }
        }
      }
    }

    for (const table of presentTables) {
      if (table.startsWith('sqlite_')) {
        continue;
      }
      if (!(AMP_ALLOWLISTED_TABLES as readonly string[]).includes(table)) {
        diagnostics.push({
          code: 'AMP_UNKNOWN_TABLE',
          message: `Table "${table}" is not a recognized AMP table.`,
          table,
        });
      }
    }

    const schemaBroken = diagnostics.some(
      (diagnostic) => diagnostic.code === 'AMP_UNKNOWN_TABLE' || diagnostic.code === 'AMP_SCHEMA_MISMATCH'
    );
    if (schemaBroken) {
      return { valid: false, diagnostics, diagnosticCount, manifest, rowCounts };
    }

    let totalEntityRows = 0;
    const entityRows: Partial<Record<string, Iterable<Record<string, unknown>>>> = {};
    const db = reader.validationDatabase;
    db.exec('CREATE TEMP TABLE amp_ids (table_name TEXT, id TEXT, PRIMARY KEY(table_name, id)) WITHOUT ROWID');
    const idsByTable: Partial<Record<AmpEntityType, { has(id: string): boolean }>> = {};

    for (const table of AMP_ENTITY_TABLES) {
      if (!presentTables.includes(table)) {
        continue;
      }
      const count = reader.rowCount(table);
      rowCounts[table] = count;
      totalEntityRows += count;
      if (count > limits.rowsPerEntity) {
        diagnostics.push({
          code: 'AMP_LIMIT_EXCEEDED',
          message: `Table "${table}" has ${count} rows; the per-entity limit is ${limits.rowsPerEntity}.`,
          table,
        });
        continue;
      }
      entityRows[table] = { [Symbol.iterator]: () => reader.readRows(table) };
      db.prepare(`INSERT OR IGNORE INTO amp_ids SELECT ?, package_record_id FROM ${table} WHERE typeof(package_record_id) = 'text'`).run(table);
      const lookup = db.prepare('SELECT 1 FROM amp_ids WHERE table_name = ? AND id = ?');
      idsByTable[table] = { has: id => Boolean(lookup.get(table, id)) };
      let previousId: string | undefined;
      for (const row of reader.readRows(table)) {
        validateEntityRow(table, row, limits, diagnostics);
        const id = row.package_record_id;
        if (typeof id === 'string') {
          if (previousId === id) {
            diagnostics.push({
              code: 'AMP_DUPLICATE_RECORD_ID',
              message: `package_record_id "${id}" appears more than once in "${table}".`,
              table,
              recordId: id,
            });
          }
          previousId = id;
        }
      }
    }

    if (totalEntityRows > limits.rowsPerPackage) {
      diagnostics.push({
        code: 'AMP_LIMIT_EXCEEDED',
        message: `Package has ${totalEntityRows} entity rows; the limit is ${limits.rowsPerPackage}.`,
      });
    }

    for (const table of AMP_ENTITY_TABLES) {
      if (!entityRows[table]) continue;
      // LEFT JOINs use the disk-backed identity index even for untrusted files
      // whose producer omitted indexes. Order findings as the old row scan did.
      // An additive column absent from an older package carries no references.
      const actualColumns = new Set(reader.columnNames(table));
      const additiveColumns = new Set(AMP_ADDITIVE_COLUMNS[table] ?? []);
      const references = AMP_ENTITY_REFERENCES[table].filter(ref => !additiveColumns.has(ref.column) || actualColumns.has(ref.column));
      // Nothing waits for a deferred reference: two contacts may well name each other as manager.
      const selfColumns = references.filter(edge => edge.targetTable === table && !edge.deferred).map(edge => edge.column);
      if (selfColumns.length && hasReferenceCycle(reader, table, selfColumns)) diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: 'Entity contains a self-reference cycle.', table });
      if (!references.length) continue;
      const queries = references.map((ref, index) => `SELECT r.package_record_id, r."${ref.column}" AS value, ${index} AS ref_index
        FROM ${table} r LEFT JOIN amp_ids target ON target.table_name = '${ref.targetTable}' AND target.id = CAST(r."${ref.column}" AS TEXT)
        WHERE ${ref.required ? `r."${ref.column}" IS NULL OR r."${ref.column}" = '' OR` : ''}
          (r."${ref.column}" IS NOT NULL AND r."${ref.column}" != '' AND target.id IS NULL)`);
      const unresolved = queries.join(' UNION ALL ');
      const total = Number((db.prepare(`SELECT COUNT(*) AS count FROM (${unresolved})`).get() as { count: number }).count);
      // Count every finding in SQL while materializing only a bounded sample.
      const sampleLimit = Math.max(0, 500 - diagnostics.length);
      diagnosticCount += Math.max(0, total - sampleLimit);
      for (const row of db.prepare(`SELECT * FROM (${unresolved}) ORDER BY package_record_id, ref_index LIMIT ?`).iterate(sampleLimit)) {
        const reference = references[Number(row.ref_index)];
        const missing = row.value === null || row.value === '';
        diagnostics.push({
          code: missing ? 'AMP_INVALID_VALUE' : 'AMP_INVALID_REFERENCE',
          message: missing ? `"${reference.column}" is required on ${table} records.` : `"${reference.column}" value "${String(row.value)}" does not resolve in "${reference.targetTable}".`,
          table, recordId: String(row.package_record_id ?? ''), field: reference.column,
        });
      }
    }

    validateAuxiliaryTables(reader, presentTables, idsByTable, limits, diagnostics);

    for (const [table, reference] of Object.entries(AMP_POLYMORPHIC_REFERENCES)) for (const row of entityRows[table] ?? []) {
      if (reference.optional && row[reference.typeColumn] == null && row[reference.idColumn] == null) continue;
      const rawType = String(row[reference.typeColumn]);
      const targetTable = (reference.typeToTable?.[rawType] ?? rawType) as AmpEntityType;
      if (!reference.targetTables.includes(targetTable) || (reference.optional ? row[reference.idColumn] == null : !idsByTable[targetTable]?.has(String(row[reference.idColumn])))) diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: reference.typeToTable ? `"${reference.idColumn}" must resolve to an included ${rawType} record.` : 'Link target must resolve to an included AMP entity.', table, recordId: String(row.package_record_id), ...(reference.typeToTable ? { field: reference.idColumn } : {}) });
    }

    for (const row of entityRows.conversation_threads ?? []) {
      const ticket = row.ticket_package_record_id != null, work = row.work_item_package_record_id != null;
      if (ticket === work || ticket && (!row.root_ticket_message_package_record_id || row.root_work_message_package_record_id) || work && (!row.root_work_message_package_record_id || row.root_ticket_message_package_record_id)) diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: 'Conversation thread requires exactly one parent and its corresponding root message.', table: 'conversation_threads', recordId: String(row.package_record_id) });
    }
    for (const [table, { kindColumn, columns }] of Object.entries(AMP_SOURCE_REFERENCES)) for (const row of entityRows[table] ?? []) {
      const named = columns[String(row[kindColumn])];
      const other = Object.values(columns).find(column => column !== named && row[column] != null);
      if (other) diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: `"${other}" does not belong to a record whose "${kindColumn}" is "${String(row[kindColumn])}".`, table, recordId: String(row.package_record_id), field: other });
    }
    for (const table of ['documents', 'document_folders'] as const) for (const row of entityRows[table] ?? []) {
      if (row.audience != null && !(AMP_DOCUMENT_AUDIENCES as readonly unknown[]).includes(row.audience)) diagnostics.push({ code: 'AMP_INVALID_VALUE', message: `Unknown audience. It must be one of ${AMP_DOCUMENT_AUDIENCES.join(', ')}.`, table, recordId: String(row.package_record_id), field: 'audience' });
    }
    for (const row of entityRows.audit_entries ?? []) {
      if (row.record_package_record_id == null) continue;
      if (!idsByTable[row.record_entity as AmpEntityType]?.has(String(row.record_package_record_id))) diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: 'The record of an audit entry does not resolve to an included entity.', table: 'audit_entries', recordId: String(row.package_record_id), field: 'record_package_record_id' });
    }
    const attachmentRows = { [Symbol.iterator]: () => presentTables.includes('attachments') ? reader.readRows('attachments') : [][Symbol.iterator]() };
    const attachmentIndex = new Map<string, number>();
    db.exec('CREATE TEMP TABLE amp_attachment_index (sha TEXT PRIMARY KEY, size INTEGER) WITHOUT ROWID');
    db.exec('CREATE TEMP TABLE amp_file_attachments (id TEXT PRIMARY KEY, count INTEGER, size INTEGER) WITHOUT ROWID');
    const indexFileAttachment = db.prepare('INSERT INTO amp_file_attachments VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET count = count + 1, size = MAX(size, excluded.size)');
    const fileAttachment = db.prepare('SELECT count, size FROM amp_file_attachments WHERE id = ?');
    const previousAttachment = db.prepare('SELECT size FROM amp_attachment_index WHERE sha = ?');
    const saveAttachment = db.prepare('INSERT OR REPLACE INTO amp_attachment_index VALUES (?, ?)');
    for (const row of attachmentRows) {
      // Count every owner row, including malformed attachments, just as the
      // original owner grouping did. This lookup must never scan attachments.
      if (row.entity_type === 'files' && typeof row.entity_package_record_id === 'string') indexFileAttachment.run(row.entity_package_record_id, row.size);
      const sha = row.sha256;
      const size = row.size;
      if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha) || !Number.isSafeInteger(size) || Number(size) < 0 || Number(size) > limits.attachmentBytes) {
        diagnostics.push({ code: 'AMP_INVALID_VALUE', message: 'Attachment sha256 and size are invalid.', table: 'attachments', recordId: String(row.package_record_id ?? '') });
        continue;
      }
      if (typeof row.entity_type !== 'string' || !idsByTable[row.entity_type as AmpEntityType]?.has(String(row.entity_package_record_id))) {
        diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: 'Attachment owner does not resolve to an included entity.', table: 'attachments', recordId: String(row.package_record_id ?? '') });
      }
      const prior = (previousAttachment.get(sha) as { size: number } | undefined)?.size;
      if (prior !== undefined && prior !== Number(size)) diagnostics.push({ code: 'AMP_INVALID_VALUE', message: 'A repeated attachment digest declares conflicting sizes.', table: 'attachments', recordId: String(row.package_record_id ?? '') });
      saveAttachment.run(sha, Number(size));
      // Only actual ZIP blobs enter this map, whose size is bounded at open.
      if (reader.attachmentPath(sha)) attachmentIndex.set(sha, Number(size));
      if (!reader.attachmentPath(sha)) diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: `Attachment ${sha} has no ZIP entry.`, table: 'attachments', recordId: String(row.package_record_id ?? '') });
      else if (reader.attachmentSize(sha) !== Number(size)) diagnostics.push({ code: 'AMP_INVALID_VALUE', message: `Attachment ${sha} size does not match its ZIP content.`, table: 'attachments', recordId: String(row.package_record_id ?? '') });
    }
    for (const file of entityRows.files ?? []) {
      const indexed = fileAttachment.get(file.package_record_id) as { count: number; size: unknown } | undefined;
      if (indexed?.count !== 1 || indexed.size !== file.size) diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: 'A file record must own exactly one attachment of the same size.', table: 'files', recordId: String(file.package_record_id) });
    }
    validateProtectedFiles(reader, presentTables, idsByTable, limits, diagnostics, rowCounts,
      (sha, size) => {
        const prior = (previousAttachment.get(sha) as { size: number } | undefined)?.size;
        saveAttachment.run(sha, size);
        const present = reader.attachmentPath(sha) !== undefined;
        if (present) attachmentIndex.set(sha, size);
        return { present, conflicting: prior !== undefined && prior !== size };
      });
    const attachmentHash = createHash('sha256');
    for (const row of db.prepare('SELECT sha, size FROM amp_attachment_index ORDER BY sha').iterate()) attachmentHash.update(`${row.sha}\t${row.size}\n`, 'utf8');
    const indexedHash = attachmentHash.digest('hex');
    if (manifest?.attachments_sha256 !== indexedHash) diagnostics.push({ code: 'AMP_HASH_MISMATCH', message: 'attachments_sha256 does not match the canonical attachment index.', field: 'attachments_sha256' });
    const contentDigests = reader.attachmentDigests();
    const indexedCount = Number((db.prepare('SELECT COUNT(*) AS count FROM amp_attachment_index').get() as { count: number }).count);
    if (contentDigests.length !== indexedCount || contentDigests.some((digest) => !attachmentIndex.has(digest))) {
      diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: 'ZIP attachment entries do not exactly match the attachment index.', table: 'attachments' });
    }
    const exclusions = { [Symbol.iterator]: () => presentTables.includes('exclusions') ? reader.readRows('exclusions') : [][Symbol.iterator]() };
    const exclusionReasons = ['msp_private', 'commercial', 'secret', 'deferred', 'attachment_unreadable'];
    for (const row of exclusions) {
      if (!exclusionReasons.includes(String(row.reason)) || typeof row.detail !== 'string' || row.detail.length === 0) {
        diagnostics.push({ code: 'AMP_INVALID_VALUE', message: 'Exclusions require a supported reason and non-empty detail.', table: 'exclusions', recordId: String(row.package_record_id ?? '') });
      }
      if ((row.entity_type == null) !== (row.entity_package_record_id == null) || (row.entity_type != null && (typeof row.entity_type !== 'string' || !idsByTable[row.entity_type as AmpEntityType]?.has(String(row.entity_package_record_id))))) {
        diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: 'Exclusion owner does not resolve to an included entity.', table: 'exclusions', recordId: String(row.package_record_id ?? '') });
      }
    }

    const auxiliaryIds = (table: 'attachments' | 'exclusions') => ({ has: (id: string) => presentTables.includes(table) && Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE package_record_id = ? LIMIT 1`).get(id)) });
    const attachmentIds = auxiliaryIds('attachments'), exclusionIds = auxiliaryIds('exclusions');
    for (const [table, columns] of Object.entries(AMP_CONTENT_COLUMNS)) for (const row of entityRows[table] ?? []) for (const field of columns) {
      if (row[field] == null) continue;
      try {
        rewriteAmpContent(row[field], url => {
          const reference = parseAmpContentUri(url);
          if (!reference) return url;
          const ids = reference.entityType === 'attachments' ? attachmentIds : reference.entityType === 'exclusions' ? exclusionIds : idsByTable[reference.entityType];
          if (!ids?.has(reference.packageRecordId)) throw new Error('Unresolved AMP content reference');
          return url;
        });
      } catch {
        diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: 'Content contains an invalid or unresolved AMP URI.', table, recordId: String(row.package_record_id), field });
      }
    }
    if (manifest && typeof manifest.content_sha256 === 'string') {
      const expectedHash = streamingContentSha256(table => presentTables.includes(table) ? reader.readCanonicalRows(table) : []);
      if (manifest.content_sha256 !== expectedHash) {
        diagnostics.push({
          code: 'AMP_HASH_MISMATCH',
          message: 'content_sha256 does not match the canonical serialization of entity tables.',
          field: 'content_sha256',
        });
      }
    }

    return { valid: diagnostics.length === 0, diagnostics, diagnosticCount, manifest, rowCounts };
  } finally {
    reader.close();
  }
}

function validateEntityRow(
  table: AmpEntityType,
  row: Record<string, unknown>,
  limits: AmpLimits,
  diagnostics: AmpDiagnostic[]
): void {
  const recordId = typeof row.package_record_id === 'string' ? row.package_record_id : undefined;

  for (const field of ['package_record_id', 'source_record_id', 'external_identifier_namespace']) {
    const value = row[field];
    if (typeof value !== 'string' || value.length === 0) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: `"${field}" must be a non-empty string.`,
        table,
        recordId,
        field,
      });
    } else if (Buffer.byteLength(value, 'utf8') > limits.opaqueIdBytes) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: `"${field}" exceeds the ${limits.opaqueIdBytes}-byte opaque identifier limit.`,
        table,
        recordId,
        field,
      });
    }
  }

  for (const [field, spec] of Object.entries(workspaceFields(table))) {
    const value = row[field];
    if (value == null) continue;
    let valid = true;
    if (['text', 'reference', 'date', 'timestamp', 'json'].includes(spec.kind)) valid = typeof value === 'string';
    if (spec.kind === 'integer') valid = Number.isSafeInteger(value);
    // Minor units only: a fractional amount would mean the producer sent currency units.
    if (spec.kind === 'money') valid = Number.isSafeInteger(value);
    if (spec.kind === 'currency') valid = typeof value === 'string' && /^[A-Z]{3}$/.test(value);
    if (spec.kind === 'number') valid = typeof value === 'number' && Number.isFinite(value);
    if (spec.kind === 'flag') valid = value === 0 || value === 1;
    if (spec.kind === 'date') valid = typeof value === 'string' && DATE_ONLY.test(value) && Number.isFinite(Date.parse(value));
    if (spec.kind === 'timestamp') valid = typeof value === 'string' && RFC3339_UTC.test(value) && Number.isFinite(Date.parse(value));
    // Workspace JSON is tenant content (an editor document, a workflow graph),
    // not extension metadata: it is bounded by the content limits, which a
    // BlockNote page or a deeply nested workflow definition legitimately needs.
    let overContentLimit = '';
    if (spec.kind === 'json' && valid) {
      try {
        const parsed = JSON.parse(String(value));
        const bytes = Buffer.byteLength(String(value));
        if (bytes > limits.contentBytes) overContentLimit = `${bytes} bytes, over the ${limits.contentBytes}-byte content limit`;
        else if (jsonDepth(parsed) > limits.contentJsonDepth) overContentLimit = `nesting depth ${jsonDepth(parsed)}, over the limit of ${limits.contentJsonDepth}`;
      } catch {
        valid = false;
      }
    }
    if (overContentLimit) {
      diagnostics.push({ code: 'AMP_LIMIT_EXCEEDED', message: `"${field}" carries ${overContentLimit}.`, table, recordId, field });
    } else if (!valid) {
      diagnostics.push({ code: 'AMP_INVALID_VALUE', message: `Invalid ${spec.kind} value for ${field}.`, table, recordId, field });
    }
  }

  // A required numeric amount (a tax percentage, a price in minor units) must be
  // present; its type was already checked above.
  for (const [field, spec] of Object.entries(workspaceFields(table))) {
    if (!spec.required || TEXTUAL_KINDS.includes(spec.kind) || row[field] != null) continue;
    diagnostics.push({
      code: 'AMP_INVALID_VALUE',
      message: `"${field}" is required on ${table} records.`,
      table,
      recordId,
      field,
    });
  }

  for (const field of ENTITY_REQUIRED_TEXT[table]) {
    const value = row[field];
    if (typeof value !== 'string' || value.length === 0) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: `"${field}" is required on ${table} records.`,
        table,
        recordId,
        field,
      });
    }
  }

  // A content-bearing field (a document body, an editor's block JSON, a
  // workflow graph) answers to the content limit; the json kinds were measured
  // against it above, so only the textual ones are checked here.
  const contentFields = ampContentFields(table);
  for (const [field, value] of Object.entries(row)) {
    if (typeof value !== 'string') continue;
    if (workspaceFields(table)[field]?.kind === 'json') continue;
    const content = contentFields.has(field);
    const limit = content ? limits.contentBytes : limits.textBytes;
    if (Buffer.byteLength(value, 'utf8') > limit) {
      diagnostics.push({
        code: 'AMP_LIMIT_EXCEEDED',
        message: `"${field}" exceeds the ${limit}-byte ${content ? 'content' : 'text'} limit.`,
        table,
        recordId,
        field,
      });
    }
  }

  const timestampColumns = table === 'time_entries' ? TIME_ENTRY_TIMESTAMP_COLUMNS : ENTITY_TIMESTAMP_COLUMNS;
  for (const field of timestampColumns) {
    const value = row[field];
    if (value == null) continue;
    if (table === 'time_entries' ? !isTimeEntryTimestamp(value) : typeof value !== 'string' || !RFC3339_UTC.test(value)) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        ...(table === 'time_entries' ? { messageCode: 'TIME_ENTRY_INTERVAL_INVALID' } : {}),
        message: `"${field}" must be an RFC 3339 UTC timestamp (e.g. 2026-01-31T12:00:00Z).`,
        table,
        recordId,
        field,
      });
    }
  }

  const declared = workspaceFields(table);
  for (const [field, range] of Object.entries(ENTITY_INTEGER_COLUMNS)) {
    if (!(field in row)) {
      continue;
    }
    const value = row[field];
    if (value === null || value === undefined) {
      continue;
    }
    // These ranges are keyed by column name, so one name covers every table
    // that uses it. A table whose own spec declares the field as `number`
    // means it: a billing line's `quantity` is a measure (1.5 hours, half a
    // unit), not the count of discrete items `product_stock.quantity` is.
    // The records of 2.8, 2.9, 2.11 and 2.12 are a tenant's own history and setup, not an import list: a landed
    // cost is a movement of zero items and a usage total can be zero. Only the kind was checked above.
    if (declared[field]?.kind === 'number' || ([...AMP_28_TABLES, ...AMP_29_TABLES, ...AMP_211_TABLES, ...AMP_212_TABLES] as readonly string[]).includes(table)) {
      continue;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < range.min || value > range.max) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: `"${field}" must be an integer between ${range.min} and ${range.max}.`,
        table,
        recordId,
        field,
      });
    }
  }

  for (const field of ENTITY_CURRENCY_COLUMNS) {
    if (!(field in row)) {
      continue;
    }
    const value = row[field];
    if (value !== null && value !== undefined && (typeof value !== 'string' || !CURRENCY_CODE.test(value))) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: `"${field}" must be an upper-case ISO 4217 currency code (e.g. EUR).`,
        table,
        recordId,
        field,
      });
    }
  }

  // Only compare usable dates; an unusable one already has its own finding.
  if (table === 'contracts' && typeof row.starts_on === 'string' && typeof row.ends_on === 'string'
    && isCalendarDate(row.starts_on) && isCalendarDate(row.ends_on) && row.ends_on < row.starts_on) {
    diagnostics.push({ code: 'AMP_INVALID_VALUE', messageCode: 'CONTRACT_DATE_ORDER', message: 'Contract ends before it starts.', table, recordId, field: 'ends_on' });
  }

  if (table === 'time_entries') {
    const minutes = row.duration_minutes;
    if (minutes != null && (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > 2147483647)) {
      diagnostics.push({ code: 'AMP_INVALID_VALUE', messageCode: 'TIME_ENTRY_DURATION_INVALID', message: 'Invalid time entry duration.', table, recordId, field: 'duration_minutes' });
    }
    if (isTimeEntryTimestamp(row.starts_at) && isTimeEntryTimestamp(row.ends_at)
      && Date.parse(row.ends_at) < Date.parse(row.starts_at)) {
      diagnostics.push({ code: 'AMP_INVALID_VALUE', messageCode: 'TIME_ENTRY_INTERVAL_INVALID', message: 'Invalid time entry interval.', table, recordId, field: 'ends_at' });
    }
  }

  if (table === 'catalog_prices') {
    const kind = row.item_kind;
    if (kind !== null && kind !== undefined && kind !== 'product' && kind !== 'service') {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: '"item_kind" must be "product" or "service".',
        table,
        recordId,
        field: 'item_kind',
      });
    }
    // An identifier-free catalog price is still useful input: the price-book
    // planner reports it against its original CSV row while allowing other
    // rows in the same reviewed import to proceed.
  }

  if (table === 'ticket_comments' && row.publication_state != null && !['draft', 'scheduled', 'published', 'cancelled'].includes(String(row.publication_state))) diagnostics.push({ code: 'AMP_INVALID_VALUE', message: 'Invalid comment publication state.', table, recordId, field: 'publication_state' });

  if (table === 'vendor_products') {
    const hasRef = typeof row.product_package_record_id === 'string' && row.product_package_record_id.length > 0;
    const hasSku = typeof row.product_sku === 'string' && row.product_sku.trim().length > 0;
    if (!hasRef && !hasSku) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: 'vendor_products records require "product_package_record_id" or "product_sku".',
        table,
        recordId,
        field: 'product_package_record_id',
      });
    }
  }

  if (table === 'checkouts') {
    const itemKind = typeof row.item_kind === 'string' ? row.item_kind : '';
    if (!(AMP_CHECKOUT_ITEM_KINDS as readonly string[]).includes(itemKind)) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: `checkout item_kind "${String(row.item_kind ?? '')}" must be one of ${AMP_CHECKOUT_ITEM_KINDS.join(', ')}.`,
        table,
        recordId,
        field: 'item_kind',
      });
    }
    if (itemKind === 'product' && !(typeof row.stock_location_package_record_id === 'string' && row.stock_location_package_record_id.length > 0)) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: 'A product checkout must name the stock location it draws from.',
        table,
        recordId,
        field: 'stock_location_package_record_id',
      });
    }
    const holderKind = typeof row.holder_kind === 'string' ? row.holder_kind : '';
    if (!(AMP_CHECKOUT_HOLDER_KINDS as readonly string[]).includes(holderKind)) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: `checkout holder_kind "${String(row.holder_kind ?? '')}" must be one of ${AMP_CHECKOUT_HOLDER_KINDS.join(', ')}.`,
        table,
        recordId,
        field: 'holder_kind',
      });
    } else {
      const hasNonEmpty = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;
      const hasFallback = hasNonEmpty(row.holder_external_identifier) || hasNonEmpty(row.holder_name);
      const hasHolderRef =
        (holderKind === 'contact' && (hasNonEmpty(row.holder_contact_package_record_id) || hasFallback)) ||
        (holderKind === 'user' && (hasNonEmpty(row.holder_user_email) || hasFallback)) ||
        (holderKind === 'location' && (hasNonEmpty(row.holder_location_package_record_id) || hasFallback)) ||
        (holderKind === 'asset' && (hasNonEmpty(row.holder_asset_package_record_id) || hasFallback)) ||
        (holderKind === 'client' && (hasNonEmpty(row.holder_organization_package_record_id) || hasFallback));
      if (!hasHolderRef) {
        diagnostics.push({
          code: 'AMP_INVALID_VALUE',
          message: `checkouts record with holder_kind "${holderKind}" must identify its holder.`,
          table,
          recordId,
          field: 'holder_kind',
        });
      }
    }
    if (row.is_open === 1 && row.checked_in_at !== null && row.checked_in_at !== undefined) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: 'An open checkout (is_open = 1) cannot carry checked_in_at.',
        table,
        recordId,
        field: 'checked_in_at',
      });
    }
  }

  for (const field of table === 'contracts' ? CONTRACT_DATE_COLUMNS : ENTITY_DATE_COLUMNS) {
    if (!(field in row)) {
      continue;
    }
    const value = row[field];
    if (value == null) continue;
    if (typeof value !== 'string' || !DATE_ONLY.test(value) || (table === 'contracts' && !isCalendarDate(value))) {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        ...(table === 'contracts' ? { messageCode: 'CONTRACT_DATE_INVALID' } : {}),
        message: `"${field}" must be a YYYY-MM-DD date.`,
        table,
        recordId,
        field,
      });
    }
  }

  const extensionJson = row.extension_json;
  if (extensionJson !== null && extensionJson !== undefined) {
    if (typeof extensionJson !== 'string') {
      diagnostics.push({
        code: 'AMP_INVALID_VALUE',
        message: 'extension_json must be a JSON string.',
        table,
        recordId,
        field: 'extension_json',
      });
    } else {
      if (Buffer.byteLength(extensionJson, 'utf8') > limits.extensionJsonBytes) {
        diagnostics.push({
          code: 'AMP_LIMIT_EXCEEDED',
          message: `extension_json exceeds the ${limits.extensionJsonBytes}-byte limit.`,
          table,
          recordId,
          field: 'extension_json',
        });
      }
      try {
        const parsed = JSON.parse(extensionJson);
        if (jsonDepth(parsed) > limits.extensionJsonDepth) {
          diagnostics.push({
            code: 'AMP_LIMIT_EXCEEDED',
            message: `extension_json exceeds nesting depth ${limits.extensionJsonDepth}.`,
            table,
            recordId,
            field: 'extension_json',
          });
        }
      } catch {
        diagnostics.push({
          code: 'AMP_INVALID_VALUE',
          message: 'extension_json is not valid JSON.',
          table,
          recordId,
          field: 'extension_json',
        });
      }
    }
  }
}

function validateAuxiliaryTables(
  reader: AmpSqliteReader,
  presentTables: string[],
  idsByTable: Partial<Record<AmpEntityType, { has(id: string): boolean }>>,
  limits: AmpLimits,
  diagnostics: AmpDiagnostic[]
): void {
  const db = reader.validationDatabase;
  db.exec('CREATE TEMP TABLE amp_custom_keys (key TEXT PRIMARY KEY) WITHOUT ROWID');
  const seen = db.prepare('INSERT OR IGNORE INTO amp_custom_keys VALUES (?)');
  for (const table of AMP_AUXILIARY_TABLES) {
    if (!presentTables.includes(table)) {
      continue;
    }
    for (const row of reader.readRows(table)) {
      const recordId = typeof row.package_record_id === 'string' ? row.package_record_id : undefined;
      const entityType = row.entity_type;

      if (table === 'package_diagnostics') {
        if (!(AMP_DIAGNOSTIC_SEVERITIES as readonly string[]).includes(String(row.severity))) {
          diagnostics.push({
            code: 'AMP_INVALID_VALUE',
            message: `Diagnostic severity "${String(row.severity)}" must be one of ${AMP_DIAGNOSTIC_SEVERITIES.join(', ')}.`,
            table,
            recordId,
            field: 'severity',
          });
        }
        continue;
      }

      // These tables have their own validation pass after the generic entity
      // references have been collected.
      if (table === 'attachments' || table === 'exclusions' || table === 'protected_files') continue;

      if (!(AMP_ENTITY_TABLES as readonly string[]).includes(String(entityType))) {
        diagnostics.push({
          code: 'AMP_INVALID_VALUE',
          message: `entity_type "${String(entityType)}" is not an AMP entity table.`,
          table,
          recordId,
          field: 'entity_type',
        });
        continue;
      }
      const targetIds = idsByTable[entityType as AmpEntityType];
      const target = row.entity_package_record_id;
      if (typeof target !== 'string' || !targetIds?.has(target)) {
        diagnostics.push({
          code: 'AMP_INVALID_REFERENCE',
          message: `entity_package_record_id "${String(target)}" does not resolve in "${String(entityType)}".`,
          table,
          recordId,
          field: 'entity_package_record_id',
        });
      }
      const valueField = table === 'custom_field_values' ? row.value_json : row.value;
      if (
        typeof valueField === 'string' &&
        Buffer.byteLength(valueField, 'utf8') > limits.extensionJsonBytes
      ) {
        diagnostics.push({
          code: 'AMP_LIMIT_EXCEEDED',
          message: `Auxiliary value exceeds the ${limits.extensionJsonBytes}-byte limit.`,
          table,
          recordId,
        });
      }
      if (table === 'custom_field_values') {
        const key = `${String(entityType)}\0${String(target)}\0${String(row.field_name)}`;
        if ((seen.run(key) as { changes: number }).changes === 0) {
          diagnostics.push({ code: 'AMP_INVALID_VALUE', message: `Duplicate custom field "${String(row.field_name)}" for ${String(entityType)} record "${String(target)}".`, table, recordId, field: 'field_name' });
        }
        if (typeof valueField !== 'string') {
          diagnostics.push({ code: 'AMP_INVALID_VALUE', message: 'value_json must be a JSON string.', table, recordId, field: 'value_json' });
        } else try {
          const parsed = JSON.parse(valueField);
          if (jsonDepth(parsed) > limits.extensionJsonDepth) throw new Error('depth');
        } catch {
          diagnostics.push({ code: 'AMP_INVALID_VALUE', message: 'value_json must be valid JSON within the allowed nesting depth.', table, recordId, field: 'value_json' });
        }
      }
    }
  }
}

/**
 * Protected files have no owning entity. Beyond their own shape, no other row may name one: a
 * record that does is passing a protected file off as an ordinary one, which an import would make
 * readable. A package that drops the protected row and renames the record cannot be told apart from
 * one that carries an ordinary file.
 */
function validateProtectedFiles(
  reader: AmpSqliteReader,
  presentTables: string[],
  idsByTable: Partial<Record<AmpEntityType, { has(id: string): boolean }>>,
  limits: AmpLimits,
  diagnostics: AmpDiagnostic[],
  rowCounts: Partial<Record<AmpTable, number>>,
  indexBlob: (sha: string, size: number) => { present: boolean; conflicting: boolean },
): void {
  const db = reader.validationDatabase;
  const table = 'protected_files';
  const relabelled = (message: string, inTable: string, recordId: unknown) =>
    diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message, table: inTable, recordId: String(recordId ?? '') });
  // Holds even when the protected rows were removed: the ids are reserved.
  for (const other of ['attachments', 'files', 'documents'] as const) {
    if (!presentTables.includes(other)) continue;
    const columns = reader.columnNames(other).filter(column => ['package_record_id', 'source_record_id', 'entity_package_record_id'].includes(column));
    const where = columns.map(column => `"${column}" LIKE '%${AMP_PROTECTED_FILE_ID_PREFIX}%'`).join(' OR ');
    for (const row of db.prepare(`SELECT package_record_id FROM ${other} WHERE ${where} LIMIT 500`).iterate()) {
      relabelled('A record uses an id reserved for protected files.', other, row.package_record_id);
    }
  }
  if (!presentTables.includes(table)) return;
  rowCounts[table] = reader.rowCount(table);
  if (rowCounts[table]! > limits.rowsPerEntity) {
    diagnostics.push({ code: 'AMP_LIMIT_EXCEEDED', message: `Table "${table}" has ${rowCounts[table]} rows; the per-entity limit is ${limits.rowsPerEntity}.`, table });
    return;
  }
  db.exec('CREATE TEMP TABLE amp_protected_ids (id TEXT PRIMARY KEY) WITHOUT ROWID');
  const claim = db.prepare('INSERT OR IGNORE INTO amp_protected_ids VALUES (?)');
  for (const row of reader.readRows(table)) {
    const recordId = String(row.package_record_id ?? '');
    const invalid = (field: string, message: string) => diagnostics.push({ code: 'AMP_INVALID_VALUE', message, table, recordId, field });
    for (const [field, limit] of [['file_id', limits.opaqueIdBytes], ['conversation_id', limits.opaqueIdBytes], ['ticket_source_record_id', limits.opaqueIdBytes],
      ['file_name', limits.textBytes], ['media_type', limits.textBytes]] as const) {
      const value = row[field];
      if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > limit) invalid(field, `"${field}" must be a non-empty string of at most ${limit} bytes.`);
    }
    if (recordId !== `${AMP_PROTECTED_FILE_ID_PREFIX}${String(row.file_id)}`) invalid('package_record_id', 'A protected file record id must name its file.');
    if (typeof row.file_id === 'string' && (claim.run(row.file_id) as { changes: number }).changes === 0) {
      diagnostics.push({ code: 'AMP_DUPLICATE_RECORD_ID', message: 'A protected file appears more than once.', table, recordId });
    }
    if (!(AMP_PROTECTED_FILE_AUDIENCES as readonly string[]).includes(String(row.audience))) invalid('audience', 'Unknown protected file audience.');
    if (row.ticket_package_record_id != null && !idsByTable.tickets?.has(String(row.ticket_package_record_id))) {
      diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: 'Protected file ticket does not resolve to an included ticket.', table, recordId, field: 'ticket_package_record_id' });
    }
    const sha = row.sha256, size = row.size;
    if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha) || !Number.isSafeInteger(size) || Number(size) < 0 || Number(size) > limits.attachmentBytes) {
      invalid('sha256', 'Protected file sha256 and size are invalid.');
      continue;
    }
    const { present, conflicting } = indexBlob(sha, Number(size));
    if (conflicting) invalid('size', 'A repeated attachment digest declares conflicting sizes.');
    if (!present) diagnostics.push({ code: 'AMP_INVALID_REFERENCE', message: `Attachment ${sha} has no ZIP entry.`, table, recordId });
    else if (reader.attachmentSize(sha) !== Number(size)) invalid('size', `Attachment ${sha} size does not match its ZIP content.`);
  }
  // An ordinary file record, or an attachment, carrying a protected file's own id.
  for (const [other, column] of [['files', 'source_record_id'], ['documents', 'source_record_id']] as const) {
    if (!presentTables.includes(other)) continue;
    for (const row of db.prepare(`SELECT r.package_record_id FROM ${other} r JOIN amp_protected_ids p ON r.${column} = p.id LIMIT 500`).iterate()) {
      relabelled('A protected file also appears as an ordinary record.', other, row.package_record_id);
    }
  }
  if (presentTables.includes('attachments')) {
    for (const row of db.prepare(`SELECT a.package_record_id FROM attachments a JOIN amp_protected_ids p
      ON a.package_record_id IN ('file-content:' || p.id, 'conversation-file:' || p.id) LIMIT 500`).iterate()) {
      relabelled('A protected file also appears as an ordinary attachment.', 'attachments', row.package_record_id);
    }
  }
}

/** Batched disk queue: no per-file scan or per-node JS graph. */
function hasReferenceCycle(reader: AmpSqliteReader, table: AmpEntityType, columns: string[]): boolean {
  const order = new SqliteRecordOrder(reader.validationDatabase);
  try {
    order.appendTable(table, columns);
    order.begin();
    while (order.take(500).length) { /* bounded IDs, set-based graph updates */ }
    return false;
  } catch (error) {
    if (error instanceof Error && error.message === 'AMP self-reference cycle') return true;
    throw error;
  } finally { order.close(); }
}
