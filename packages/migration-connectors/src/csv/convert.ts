import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import {
  AMP_ENTITY_TABLES,
  AMP_FORMAT_VERSION,
  type AmpEntityType,
  type AmpManifest,
  type AmpPackageDiagnosticRecord,
} from '@alga-psa/migration-spec';
import { AmpPackageBuilder, validateAmpPackage } from '@alga-psa/migration-sdk';
import { appendEntityRows, type CsvConversionDiagnostic, type StreamingEntityRowsInput } from './engine';
import type { CsvFormat } from '@alga-psa/core/csvFile';
import { parseSpreadsheet, requireRows, SpreadsheetReadError, streamSpreadsheet, type ParsedSheet, type StreamingSheet } from './parse';
import {
  describePriceBookMonetaryDestinations,
  inferPriceBookMappingFromHeaders,
  inferSpreadsheetMappingFromHeaders,
  isPriceBookTarget,
  type PriceBookMonetaryDestination,
} from './mapping';
import {
  extractMarketplacePriceBookRows,
  streamPriceBookInputs,
  type MarketplaceSpreadsheetExtraction,
} from './priceBook';
import { toRfc3339Seconds } from './values';

/** One source file in a conversion config. */
export interface CsvConvertFileEntry {
  entityType: AmpEntityType;
  /** CSV or XLSX path, resolved relative to the config file's directory. */
  path: string;
  /** Source column header -> canonical AMP column for `entityType`. */
  mapping: Record<string, string>;
  /**
   * How mapped reference columns identify their target: `source_record_id`
   * (the default and only mode in v1) means values are SOURCE ids of the
   * target entity and are rewritten to the target's `package_record_id`.
   */
  referenceBy?: 'source_record_id';
}

export interface CsvConvertConfig {
  outputPath: string;
  namespace: string;
  sourceSystem: string;
  producerVersion?: string;
  /**
   * ISO 4217 code used to read the decimals of money cells whose currency
   * cell is blank. Supply the tenant's currency; omit it and such cells are
   * dropped with a diagnostic. Never defaulted here.
   */
  defaultCurrency?: string;
  files: CsvConvertFileEntry[];
}

export interface CsvConversionResult {
  outputPath: string;
  manifest: AmpManifest;
  rowCounts: Record<string, number>;
  diagnostics: CsvConversionDiagnostic[];
  /** Total findings before the returned sample is bounded. */
  diagnosticCount: number;
  /** Result of validating the written package. Invalid output is returned, not thrown. */
  valid: boolean;
  validationDiagnosticCount: number;
  /** Backwards-compatible conformance result retained for existing callers. */
  counts: Record<string, number>;
  /** Full SDK validation output, not just its compact summary. */
  validation: ReturnType<typeof validateAmpPackage>;
}

/** Manifest identity plus prepared inputs; the seam connectors build on. */
export interface RunConversionOptions {
  outputPath: string;
  namespace: string;
  sourceSystem: string;
  producerName: string;
  producerVersion: string;
  excludeRecordTypes?: readonly string[];
  /** Entities whose source ids also travel in `external_identifiers`. None by default. */
  externalIdentifierTypes?: readonly AmpEntityType[];
  ticketAttachments?: AsyncIterable<{ id: string; ticket: string; name: string; size: string }>;
  inputs: Iterable<StreamingEntityRowsInput> | AsyncIterable<StreamingEntityRowsInput>;
  /**
   * Diagnostics the caller produced before the mapping engine ran (a missing
   * optional feed, a normalization note). They join the engine's own in the
   * package's `package_diagnostics` table and in the returned result.
   */
  extraDiagnostics?: CsvConversionDiagnostic[];
}

const PRODUCER_NAME = 'alga-csv-adapter';
const DEFAULT_PRODUCER_VERSION = '1.0.0';
const MAX_DIAGNOSTIC_ROWS = 500;

/** Read a JSON conversion config from disk and convert the files it lists. */
export async function convertSpreadsheetsToAmp(configPath: string): Promise<CsvConversionResult> {
  const absoluteConfigPath = resolve(configPath);
  let text: string;
  try {
    text = await readFile(absoluteConfigPath, 'utf8');
  } catch (error) {
    throw new Error(
      `Cannot read conversion config ${absoluteConfigPath}: ${(error as Error).message}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Conversion config ${absoluteConfigPath} is not valid JSON: ${(error as Error).message}`
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Conversion config ${absoluteConfigPath} must be a JSON object.`);
  }
  return convertSpreadsheets(parsed as CsvConvertConfig, dirname(absoluteConfigPath));
}

/**
 * Convert the configured CSV/XLSX files into one AMP package. File and
 * output paths are resolved relative to `baseDir`. The written package is
 * validated; an invalid package is reported via `valid`, never thrown, so
 * callers can see why.
 */
export async function convertSpreadsheets(
  config: CsvConvertConfig,
  baseDir: string
): Promise<CsvConversionResult> {
  validateConfig(config);

  const inputs: StreamingEntityRowsInput[] = [];
  const notes: CsvConversionDiagnostic[] = [];
  for (const entry of config.files) {
    const filePath = resolve(baseDir, entry.path);
    const sheet = await streamSpreadsheet(filePath, {}, 'spreadsheet');
    if (config.files.length === 1) await requireRows(sheet, filePath);
    const label = isAbsolute(entry.path) ? basename(entry.path) : entry.path;
    notes.push(...fileFormatNotes(sheet, label));
    inputs.push({
      entityType: entry.entityType,
      label,
      headers: sheet.headers,
      rows: sheet.rows,
      mapping: entry.mapping,
      defaultCurrency: config.defaultCurrency,
      decimalMark: sheet.format?.decimalMark,
    });
  }

  return runConversion({
    outputPath: resolve(baseDir, config.outputPath),
    namespace: config.namespace,
    sourceSystem: config.sourceSystem,
    producerName: PRODUCER_NAME,
    producerVersion: config.producerVersion ?? DEFAULT_PRODUCER_VERSION,
    inputs,
    extraDiagnostics: notes,
  });
}

/** Convert a bounded upload from one read, reusing the parsed headers for inference. */
export async function convertSpreadsheetUpload(
  config: Pick<CsvConvertConfig, 'outputPath' | 'namespace' | 'sourceSystem' | 'defaultCurrency'>
    & Omit<CsvConvertFileEntry, 'mapping'> & { mapping?: Record<string, string> },
): Promise<CsvConversionResult> {
  const sheet = await readSpreadsheetUpload(config.path);
  const mapping = config.mapping ?? inferSpreadsheetMappingFromHeaders(sheet.headers, config.entityType);
  if (Object.keys(mapping).length === 0) throw new Error('AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS');
  const label = 'Spreadsheet';
  async function* rows() { yield* sheet.rows; }
  return runConversion({
    outputPath: config.outputPath,
    namespace: config.namespace,
    sourceSystem: config.sourceSystem,
    producerName: PRODUCER_NAME,
    producerVersion: DEFAULT_PRODUCER_VERSION,
    inputs: [{ entityType: config.entityType, label, headers: sheet.headers, rows: rows(), mapping,
      defaultCurrency: config.defaultCurrency, decimalMark: sheet.format?.decimalMark }],
    extraDiagnostics: fileFormatNotes(sheet, label),
  });
}

async function readSpreadsheetUpload(path: string): Promise<ParsedSheet> {
  const sheet = await parseSpreadsheet(path);
  if (sheet.format && !sheet.rows.length) {
    throw new SpreadsheetReadError('empty', path, 'The CSV has no rows below its header row.');
  }
  return sheet;
}

type SheetFormat = Pick<StreamingSheet, 'format' | 'encodingAssumed'>;

/** Report the detected format and flag encodings that could not be identified with certainty. */
export function fileFormatNotes({ format, encodingAssumed }: SheetFormat, label: string, feed?: string): CsvConversionDiagnostic[] {
  if (!format || (format.encoding === 'utf-8' && format.delimiter === ',')) return [];
  const { encoding, delimiter, decimalMark } = format;
  const notes: CsvConversionDiagnostic[] = [{
    severity: 'info',
    code: 'CSV_FILE_FORMAT',
    message: `${label} was read as ${encoding} text with ${JSON.stringify(delimiter)} between columns.`,
    params: { ...(feed ? { feed } : {}), encoding, delimiter, decimalMark },
  }];
  if (encodingAssumed) notes.push({
    severity: 'info',
    code: 'CSV_ENCODING_ASSUMED',
    message: `The CSV was read using an assumed encoding of ${encoding}.`,
    params: { encoding },
  });
  return notes;
}

/**
 * Build, write, and validate a package from prepared inputs. Exported so
 * connectors reuse the mapping engine, diagnostics capture, and validation
 * pass under their own producer identity.
 */
export async function runConversion(options: RunConversionOptions): Promise<CsvConversionResult> {
  requireNonEmpty(options.outputPath, 'outputPath');
  requireNonEmpty(options.namespace, 'namespace');
  requireNonEmpty(options.sourceSystem, 'sourceSystem');
  requireNonEmpty(options.producerName, 'producerName');
  requireNonEmpty(options.producerVersion, 'producerVersion');

  // The caller's array, not a copy: a connector's value transform runs during
  // buildEntityRows and appends to the array it was given.
  const diagnostics: CsvConversionDiagnostic[] = options.extraDiagnostics ?? [];
  // Keep the established 500 package findings and a truncation count. Returned
  // diagnostics also stay bounded; small exports retain identical diagnostics.
  for (const type of options.excludeRecordTypes ?? []) {
    diagnostics.push({ severity: 'info', code: 'RECORD_TYPE_EXCLUDED', message: `${type}: Excluded by operator`, params: { type } });
  }
  let diagnosticCount = diagnostics.length;
  diagnostics.length = Math.min(diagnostics.length, MAX_DIAGNOSTIC_ROWS);
  Object.defineProperty(diagnostics, 'push', { configurable: true, value: (...items: CsvConversionDiagnostic[]) => {
    diagnosticCount += items.length;
    Array.prototype.push.apply(diagnostics, items.slice(0, Math.max(0, MAX_DIAGNOSTIC_ROWS - diagnostics.length)));
    return diagnosticCount;
  } });
  const builder = new AmpPackageBuilder(options.outputPath).begin({
    format_version: AMP_FORMAT_VERSION, package_id: randomUUID(),
    created_at: toRfc3339Seconds(new Date()), producer_name: options.producerName,
    producer_version: options.producerVersion, source_system: options.sourceSystem,
  });
  let manifest: AmpManifest;
  let rowCounts: Record<string, number>;
  try {
    rowCounts = await appendEntityRows(builder, options.inputs, options.namespace, diagnostics, options.excludeRecordTypes, options.externalIdentifierTypes);
    if (options.ticketAttachments) {
      const owner = builder.stagingDatabase.prepare('SELECT 1 FROM tickets WHERE package_record_id = ?');
      const batch: Record<string, unknown>[] = [];
      let count = 0;
      for await (const file of options.ticketAttachments) {
        if (!file.id?.trim() || !file.ticket?.trim()) throw new Error('Attachment metadata requires file and ticket identifiers.');
        const ticket = `tickets-${file.ticket.trim()}`;
        const detail = `Ticket ${file.ticket} — ${file.name} (${file.size} bytes). File contents unavailable.`;
        batch.push({
          package_record_id: `attachment-${file.id.trim()}`, reason: 'attachment_unreadable', detail,
          // A ticket skipped for missing required fields still has an auditable source ID in detail.
          ...(owner.get(ticket) ? { entity_type: 'tickets', entity_package_record_id: ticket } : {}),
        });
        if (batch.length === 500) builder.appendRows('exclusions', batch.splice(0));
        count++;
        diagnostics.push({ severity: 'warning', code: 'ATTACHMENT_UNREADABLE', message: detail,
          params: { ticket: file.ticket, name: file.name, size: file.size } });
      }
      if (batch.length) builder.appendRows('exclusions', batch);
      rowCounts.exclusions = count;
    }
    builder.appendRows('package_diagnostics', toDiagnosticRows(diagnostics, diagnosticCount) as unknown as Record<string, unknown>[]);
    manifest = builder.finalize();
  } finally { builder.abort(); }

  const validation = validateAmpPackage(options.outputPath);

  return {
    outputPath: options.outputPath,
    manifest,
    rowCounts,
    diagnostics,
    diagnosticCount,
    valid: validation.valid,
    validationDiagnosticCount: validation.diagnosticCount,
    counts: rowCounts,
    validation,
  };
}

function validateConfig(config: CsvConvertConfig): void {
  requireNonEmpty(config.outputPath, 'outputPath');
  requireNonEmpty(config.namespace, 'namespace');
  requireNonEmpty(config.sourceSystem, 'sourceSystem');
  if (config.producerVersion !== undefined) {
    requireNonEmpty(config.producerVersion, 'producerVersion');
  }
  if (!Array.isArray(config.files) || config.files.length === 0) {
    throw new Error('Conversion config must list at least one file entry in "files".');
  }
  config.files.forEach((entry, index) => {
    const where = `files[${index}]`;
    if (!(AMP_ENTITY_TABLES as readonly string[]).includes(entry.entityType)) {
      throw new Error(
        `${where}: entityType "${String(entry.entityType)}" is not an AMP entity table. ` +
          `Expected one of: ${AMP_ENTITY_TABLES.join(', ')}.`
      );
    }
    requireNonEmpty(entry.path, `${where}.path`);
    if (
      entry.mapping === null ||
      typeof entry.mapping !== 'object' ||
      Array.isArray(entry.mapping) ||
      Object.keys(entry.mapping).length === 0
    ) {
      throw new Error(`${where}: mapping must be a non-empty object of source header -> AMP column.`);
    }
    for (const [header, target] of Object.entries(entry.mapping)) {
      if (typeof target !== 'string' || target.length === 0) {
        throw new Error(`${where}: mapping for source column "${header}" must be a column name.`);
      }
    }
    if (entry.referenceBy !== undefined && entry.referenceBy !== 'source_record_id') {
      throw new Error(
        `${where}: referenceBy "${String(entry.referenceBy)}" is not supported; the only mode is "source_record_id".`
      );
    }
  });
}

function requireNonEmpty(value: string, name: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Conversion option "${name}" must be a non-empty string.`);
  }
}

/**
 * Conversion diagnostics also land in the package's `package_diagnostics`
 * table, capped at 500 rows; a final info row records any truncation.
 */
function toDiagnosticRows(diagnostics: CsvConversionDiagnostic[], total = diagnostics.length): AmpPackageDiagnosticRecord[] {
  const truncated = total > MAX_DIAGNOSTIC_ROWS;
  const kept = truncated ? diagnostics.slice(0, MAX_DIAGNOSTIC_ROWS - 1) : diagnostics;
  const rows: AmpPackageDiagnosticRecord[] = kept.map((diagnostic, index) => ({
    package_record_id: `diag-${index + 1}`,
    severity: diagnostic.severity,
    code: diagnostic.code,
    message: diagnostic.message,
    entity_type: diagnostic.entityType ?? null,
  }));
  if (truncated) {
    rows.push({
      package_record_id: `diag-${MAX_DIAGNOSTIC_ROWS}`,
      severity: 'info',
      code: 'CSV_DIAGNOSTICS_TRUNCATED',
      message: `${total - kept.length} further diagnostic(s) were truncated from this table.`,
    });
  }
  return rows;
}

export interface PriceBookConvertConfig {
  outputPath: string;
  namespace: string;
  sourceSystem: string;
  producerVersion?: string;
  /** Job currency, or the tenant default; read for a blank currency cell. Never defaulted here. */
  defaultCurrency?: string;
  path: string;
  /** Source header -> price book target (see PRICE_BOOK_TARGETS and `price:<CCY>`). */
  mapping: Record<string, string>;
  /** Enable marketplace extended targets (wholesale cost, suggested retail reference, supplier offer metadata). */
  includeMarketplace?: boolean;
  /** What the user chose instead of the detected format of a CSV file. */
  format?: Partial<CsvFormat>;
}

/** Convert one price book spreadsheet into an AMP package of items plus catalog prices. */
export async function convertPriceBookSpreadsheet(
  config: PriceBookConvertConfig,
  baseDir: string
): Promise<CsvConversionResult> {
  requireNonEmpty(config.outputPath, 'outputPath');
  requireNonEmpty(config.namespace, 'namespace');
  requireNonEmpty(config.sourceSystem, 'sourceSystem');
  requireNonEmpty(config.path, 'path');
  const entries = Object.entries(config.mapping ?? {});
  if (entries.length === 0) {
    throw new Error('Price book mapping must be a non-empty object of source header -> price book column.');
  }
  for (const [header, target] of entries) {
    if (!isPriceBookTarget(target, { includeMarketplace: config.includeMarketplace })) {
      throw new Error(`Mapping for source column "${header}" targets "${target}", which is not a price book column.`);
    }
  }
  const sheet = await streamSpreadsheet(resolve(baseDir, config.path), config.format);
  const conversionDiagnostics = fileFormatNotes(sheet, config.path);
  const inputs = streamPriceBookInputs(sheet, config.mapping, {
    label: config.path,
    defaultCurrency: config.defaultCurrency,
    decimalMark: sheet.format?.decimalMark,
    diagnostics: conversionDiagnostics,
    includeMarketplace: config.includeMarketplace,
  });
  const result = await runConversion({
    outputPath: resolve(baseDir, config.outputPath),
    namespace: config.namespace,
    sourceSystem: config.sourceSystem,
    producerName: PRODUCER_NAME,
    producerVersion: config.producerVersion ?? DEFAULT_PRODUCER_VERSION,
    inputs,
    extraDiagnostics: conversionDiagnostics,
  });
  return result;
}

export interface SpreadsheetInspection {
  headers: string[];
  sampleRows: Array<Record<string, string>>;
  /** The proposed price book mapping (header -> target). */
  mapping: Record<string, string>;
  /** How a CSV file was read; absent for a workbook. */
  format?: CsvFormat;
  /** Present when marketplace mode is enabled: labelled destinations for mapped monetary columns. */
  monetaryDestinations?: PriceBookMonetaryDestination[];
}

const MAX_SAMPLE_VALUE = 120;
const MAX_SAMPLE_ROWS = 5;

/** The first rows, cut to a readable length. Reads the whole file, which also checks every row. */
async function readSampleRows(sheet: StreamingSheet, limit: number): Promise<Array<Record<string, string>>> {
  const sampleRows: Array<Record<string, string>> = [];
  for await (const row of sheet.rows) {
    if (sampleRows.length < limit) {
      sampleRows.push(Object.fromEntries(
        sheet.headers.map((header) => [header, String(row[header] ?? '').slice(0, MAX_SAMPLE_VALUE)])
      ));
    }
  }
  return sampleRows;
}

/** What the mapping step of a single-spreadsheet import shows. */
export interface EntitySpreadsheetInspection {
  headers: string[];
  sampleRows: Array<Record<string, string>>;
  /** The proposed mapping (header -> AMP column). Empty when no column was recognized. */
  mapping: Record<string, string>;
  /** How a CSV file was read; absent for a workbook. */
  format?: CsvFormat;
}

/** Reads a file the way its conversion will, so that headers and format are the ones the mapping meets there. */
export async function inspectEntitySpreadsheet(path: string, entityType: AmpEntityType): Promise<EntitySpreadsheetInspection> {
  const sheet = await streamSpreadsheet(path, {}, 'spreadsheet');
  await requireRows(sheet, path);
  return {
    // A workbook may repeat a header; its rows have one value for it.
    headers: [...new Set(sheet.headers)],
    sampleRows: await readSampleRows(sheet, MAX_SAMPLE_ROWS),
    mapping: inferSpreadsheetMappingFromHeaders(sheet.headers, entityType),
    ...(sheet.format ? { format: sheet.format } : {}),
  };
}

/** Headers, a few sample rows and the inferred price book mapping, for the column mapping step. */
export async function inspectSpreadsheet(
  path: string,
  options: { sampleRows?: number; includeMarketplace?: boolean; format?: Partial<CsvFormat> } = {}
): Promise<SpreadsheetInspection> {
  const sheet = await streamSpreadsheet(path, options.format);
  await requireRows(sheet, path);
  const limit = Math.min(Math.max(options.sampleRows ?? MAX_SAMPLE_ROWS, 0), MAX_SAMPLE_ROWS);
  const sampleRows = await readSampleRows(sheet, limit);
  const mapping = inferPriceBookMappingFromHeaders(sheet.headers, {
    includeMarketplace: options.includeMarketplace,
  });
  return {
    headers: sheet.headers,
    sampleRows,
    mapping,
    ...(sheet.format ? { format: sheet.format } : {}),
    ...(options.includeMarketplace
      ? { monetaryDestinations: describePriceBookMonetaryDestinations(mapping) }
      : {}),
  };
}

/**
 * Streams a spreadsheet file and extracts marketplace wholesale cost,
 * suggested retail reference, and sell price rows with labelled destinations.
 */
export async function extractMarketplaceRowsFromSpreadsheet(
  path: string,
  mapping: Record<string, string>,
  options: { defaultCurrency?: string; defaultEffectiveDate?: string; format?: Partial<CsvFormat> } = {}
): Promise<MarketplaceSpreadsheetExtraction> {
  const sheet = await streamSpreadsheet(path, options.format);
  const rows: Array<Record<string, string>> = [];
  for await (const row of sheet.rows) {
    rows.push(row);
  }
  return extractMarketplacePriceBookRows(
    { headers: sheet.headers, rows },
    mapping,
    { ...options, decimalMark: sheet.format?.decimalMark }
  );
}
