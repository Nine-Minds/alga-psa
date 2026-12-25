import type { CsvDecimalMark } from '@alga-psa/core/csvValues';
import { AmpPackageBuilder } from '@alga-psa/migration-sdk';
import {
  AMP_ASSUMED_CURRENCY_EXTENSION_KEY,
  AMP_BILLING_FREQUENCY_TEXT_EXTENSION_KEY,
  AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY,
  AMP_COST_ERROR_EXTENSION_KEY,
  AMP_COST_TEXT_EXTENSION_KEY,
  AMP_ENTITY_REFERENCES,
  AMP_LIMITS,
  AMP_PRICE_ERROR_EXTENSION_KEY,
  AMP_PRICE_TEXT_EXTENSION_KEY,
  AMP_TABLE_COLUMNS,
  normalizeContractBillingFrequency,
  type AmpEntityType,
  type AmpRecord,
  type AmpCustomFieldValueRecord,
} from '@alga-psa/migration-spec';
import { fileRowOf } from './fileRows';
import {
  normalizeBooleanFlag,
  normalizeCurrencyCode,
  normalizeDateOnly,
  normalizeTimestamp,
  normalizeWholeNumber,
  parseMoneyToMinorUnits,
  spreadsheetKey,
  type MoneyParseFailure,
} from './values';

/**
 * A conversion diagnostic. `sourceRow` is the row of the spreadsheet, whose
 * header row is 1, so that the operator finds it. Records that do not come from
 * a spreadsheet are counted from 1. Derived `row-<n>` source_record_ids count
 * the data rows instead: they must stay the same when a file is imported again.
 */
export interface CsvConversionDiagnostic {
  severity: 'info' | 'warning';
  code: string;
  message: string;
  /** Structured context for translated browser diagnostics; message remains useful to CLI callers. */
  params?: Record<string, string | number>;
  entityType?: AmpEntityType;
  sourceRow?: number;
}

/**
 * Optional per-value hook applied to a mapped value before generic
 * normalization. Returning `undefined` drops the value; the hook is expected
 * to have emitted its own warning through `warn`. `column` is the source header.
 */
export type CsvValueTransform = (
  targetColumn: string,
  value: string,
  warn: (code: string, message: string) => void,
  column: string
) => string | undefined;

/** For a producer that reads a number itself and finds that it can mean two. */
export function ambiguousValueNote(
  label: string, entityType: AmpEntityType, column: string, value: string, sourceRow: number | undefined,
): CsvConversionDiagnostic {
  return {
    severity: 'warning', code: 'CSV_AMBIGUOUS_VALUE', entityType, sourceRow, params: { feed: label, column },
    message: `${label} row ${sourceRow}: "${value}" in column "${column}" can mean a decimal number or thousands; the value was dropped.`,
  };
}

/** One parsed source file bound to an AMP entity table. */
export interface EntityRowsInput {
  entityType: AmpEntityType;
  /** Human-readable source label (usually the file path) for diagnostics. */
  label: string;
  headers: string[];
  excludeRecordTypes?: readonly string[];
  rows: Array<Record<string, string>>;
  /** Source column header -> canonical AMP column. */
  mapping: Record<string, string>;
  transformValue?: CsvValueTransform;
  /** Connector-selected source metadata stored as extensions instead of custom fields. */
  extensionColumns?: readonly string[];
  /**
   * ISO 4217 code whose minor-unit exponent is used for a money cell whose
   * currency cell is blank (the tenant's currency, resolved by the caller).
   * The record's currency column stays null so the applier resolves the
   * tenant currency at apply time; the assumption is recorded in
   * `extension_json` so the applier can refuse a mismatched tenant currency.
   */
  defaultCurrency?: string;
  /** How the source writes decimals. A decimal point unless the file says otherwise. */
  decimalMark?: CsvDecimalMark;
}

export interface BuiltEntityRows {
  entityRows: Partial<Record<AmpEntityType, AmpRecord[]>>;
  customFieldValues: AmpCustomFieldValueRecord[];
  rowCounts: Record<string, number>;
}

/** Columns the converter derives itself; mapping onto them is a config error. */
const DERIVED_COLUMNS = ['package_record_id', 'external_identifier_namespace', 'extension_json'];

/**
 * Mapping targets the engine derives from source data rather than copying
 * verbatim. They are not AMP columns, so they are valid only where the engine
 * knows how to expand them.
 */
export const FULL_NAME_COLUMN = 'full_name';
export const CLIENT_NAME_COLUMN = 'client_name';
const SPECIAL_MAPPING_TARGETS: ReadonlySet<string> = new Set([FULL_NAME_COLUMN, CLIENT_NAME_COLUMN]);
/** Price book producers carry an unreadable price's text and reason into `extension_json` (catalog_prices only). */
const PRICE_EXTENSION_TARGETS: ReadonlySet<string> = new Set([
  AMP_PRICE_TEXT_EXTENSION_KEY, AMP_PRICE_ERROR_EXTENSION_KEY, AMP_COST_TEXT_EXTENSION_KEY, AMP_COST_ERROR_EXTENSION_KEY,
]);

/** Money column -> the currency column that supplies its minor-unit exponent. */
export const MONEY_COLUMN_CURRENCY: Readonly<Record<string, string>> = {
  price_minor: 'price_currency',
  cost_minor: 'cost_currency',
  unit_cost_minor: 'cost_currency',
  rate_minor: 'currency',
};
/**
 * A sheet with one generic `Currency` column maps it to `price_currency`; cost
 * falls back to it when the row has no cost currency of its own, so a cost is
 * never read or stored under the tenant currency when the sheet declared one.
 */
const CURRENCY_FALLBACK: Readonly<Record<string, string>> = { cost_currency: 'price_currency' };
const CURRENCY_COLUMNS: ReadonlySet<string> = new Set(['price_currency', 'cost_currency', 'currency']);
const FLAG_COLUMNS: ReadonlySet<string> = new Set(['is_internal', 'is_active', 'is_preferred', 'billable']);
const MAX_LEAD_TIME_DAYS = 3650;

const MONEY_FAILURE_MESSAGES: Record<MoneyParseFailure, string> = {
  currency: 'its currency is not a supported ISO 4217 code',
  negative: 'negative amounts are not allowed',
  precision: 'it has more decimal places than the currency allows',
  invalid: 'it is not a plain decimal amount (digits with an optional decimal point)',
  overflow: 'it is too large',
  ambiguous: 'it can mean a decimal number or thousands',
};

const TIMESTAMP_COLUMNS = ['created_at', 'updated_at', 'closed_at'];

/**
 * Non-reference columns a row must carry to be writable at all; rows missing
 * one are skipped with a diagnostic instead of producing an invalid package.
 * Mirrors the validator's required-text rules (spec `NOT NULL` columns).
 */
const REQUIRED_TEXT_COLUMNS: Partial<Record<AmpEntityType, readonly string[]>> = {
  organizations: ['name'],
  locations: ['name'],
  // Contacts must be applicable: email is always required, and at least one
  // name column is required via REQUIRED_ANY_OF_COLUMNS below.
  contacts: ['email'],
  tickets: ['title'],
  ticket_comments: ['body'],
  assets: ['name'],
  contracts: ['name'],
  time_entries: ['starts_at'],
  products: ['name'],
  services: ['name'],
  catalog_prices: [],
  vendor_products: ['vendor_name'],
};

/** When declared, at least one of these columns must be non-empty. */
const REQUIRED_ANY_OF_COLUMNS: Partial<Record<AmpEntityType, readonly string[]>> = {
  contacts: ['first_name', 'last_name'],
  // A price-list row must say which product it prices: either a product
  // record from the same package or a SKU matched against the tenant catalog.
  vendor_products: ['product_package_record_id', 'product_sku'],
  // Catalog price rows without an item key are retained so the price-book
  // planner can report their original source row alongside actionable rows.
};

interface BuiltRecord {
  record: Record<string, unknown>;
  sourceRow: number;
  label: string;
}

function requiredColumns(entityType: AmpEntityType): string[] {
  // Catalog price rows may reach the price-book planner without an item key;
  // it reports the source-row error there instead of dropping it in conversion.
  if (entityType === 'catalog_prices') return [...(REQUIRED_TEXT_COLUMNS[entityType] ?? [])];
  const references = AMP_ENTITY_REFERENCES[entityType]
    .filter((reference) => reference.required)
    .map((reference) => reference.column);
  return [...(REQUIRED_TEXT_COLUMNS[entityType] ?? []), ...references];
}

/** Cut a string to at most `maxBytes` of UTF-8 without splitting a character. */
function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  // Step back off continuation bytes so the cut lands on a character boundary.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/**
 * Split a single full-name column into first and last name. Handles
 * "First Last" and "Last, First"; a single token becomes the first name so the
 * row stays usable.
 */
function splitFullName(value: string): { firstName: string; lastName: string } | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const commaIndex = trimmed.indexOf(',');
  if (commaIndex >= 0) {
    const lastName = trimmed.slice(0, commaIndex).trim();
    const firstName = trimmed.slice(commaIndex + 1).trim();
    if (!firstName && !lastName) {
      return null;
    }
    return { firstName, lastName };
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 1) {
    return { firstName: parts[0], lastName: '' };
  }
  return { firstName: parts.slice(0, -1).join(' '), lastName: parts[parts.length - 1] };
}

/**
 * Turn parsed source rows into canonical AMP entity rows.
 *
 * Per row: mapped values are normalized (timestamps, dates, flags), unmapped
 * columns are preserved into `extension_json`, identity columns are derived,
 * and rows that are empty, missing a required column, or duplicate an earlier
 * source id are skipped with a warning diagnostic. After all files are
 * processed, mapped reference columns (which carry SOURCE ids of the target
 * entity) are rewritten to the target's `package_record_id`. A reference to a
 * row this converter skipped is cleared, or takes its own row with it when the
 * reference is required; any other unresolvable reference is left as-is for
 * the validator to flag, plus a warning.
 */
export function buildEntityRows(
  inputs: EntityRowsInput[],
  namespace: string,
  diagnostics: CsvConversionDiagnostic[]
): BuiltEntityRows {
  const built = new Map<AmpEntityType, BuiltRecord[]>();
  const idsByEntity = new Map<AmpEntityType, Set<string>>();
  const skippedIdsByEntity = new Map<AmpEntityType, Set<string>>();
  let customFieldValues: AmpCustomFieldValueRecord[] = [];
  let customFieldId = 0;

  for (const input of inputs) {
    const records = built.get(input.entityType) ?? [];
    built.set(input.entityType, records);
    const ids = idsByEntity.get(input.entityType) ?? new Set<string>();
    idsByEntity.set(input.entityType, ids);
    const skippedIds = skippedIdsByEntity.get(input.entityType) ?? new Set<string>();
    skippedIdsByEntity.set(input.entityType, skippedIds);
    const consumer = createRowConsumer(input, namespace, diagnostics, ids, records, customFieldValues, () => ++customFieldId, skippedIds);
    for (const row of input.rows) consumer.consume(row);
    consumer.finish();
  }

  const dropped = dropRowsRequiringSkippedRecords(built, idsByEntity, skippedIdsByEntity, diagnostics);
  if (dropped.size > 0) {
    customFieldValues = customFieldValues.filter(
      (value) => !dropped.has(`${value.entity_type}:${value.entity_package_record_id}`)
    );
  }
  rewriteReferences(built, idsByEntity, skippedIdsByEntity, diagnostics);

  const entityRows: Partial<Record<AmpEntityType, AmpRecord[]>> = {};
  const rowCounts: Record<string, number> = {};
  for (const [entityType, records] of built) {
    entityRows[entityType] = records.map((built) => built.record as AmpRecord);
    rowCounts[entityType] = records.length;
  }
  return { entityRows, customFieldValues, rowCounts };
}

function validateMapping(input: Omit<EntityRowsInput, 'rows'>): void {
  const { entityType, label, mapping } = input;
  const allowedColumns = AMP_TABLE_COLUMNS[entityType];
  for (const [header, target] of Object.entries(mapping)) {
    if (!input.headers.includes(header)) {
      throw new Error(
        `${label}: mapped source column "${header}" is not present in the file header (${input.headers.join(', ')}).`
      );
    }
    if (DERIVED_COLUMNS.includes(target)) {
      throw new Error(
        `${label}: mapping target "${target}" is derived by the converter and cannot be mapped from source column "${header}".`
      );
    }
    if (PRICE_EXTENSION_TARGETS.has(target)) {
      if (entityType !== 'catalog_prices') {
        throw new Error(`${label}: mapping target "${target}" is only valid for catalog_prices.`);
      }
      continue;
    }
    if (SPECIAL_MAPPING_TARGETS.has(target)) {
      if (entityType !== 'contacts') {
        throw new Error(
          `${label}: mapping target "${target}" is only valid for contacts.`
        );
      }
      continue;
    }
    if (!allowedColumns.includes(target)) {
      throw new Error(
        `${label}: mapping target "${target}" is not a column of AMP entity "${entityType}". ` +
          `Allowed targets: ${allowedColumns.join(', ')}.`
      );
    }
  }
}

/**
 * A row whose required reference points at a skipped row cannot be written
 * either. Dropping it can orphan further rows, so this repeats until stable.
 * Returns the dropped rows as `<entity>:<package_record_id>`.
 */
function dropRowsRequiringSkippedRecords(
  built: Map<AmpEntityType, BuiltRecord[]>,
  idsByEntity: Map<AmpEntityType, Set<string>>,
  skippedIdsByEntity: Map<AmpEntityType, Set<string>>,
  diagnostics: CsvConversionDiagnostic[]
): Set<string> {
  const dropped = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [entityType, records] of built) {
      const required = AMP_ENTITY_REFERENCES[entityType].filter((reference) => reference.required);
      if (required.length === 0) {
        continue;
      }
      const kept = records.filter(({ record, sourceRow, label }) => {
        const broken = required.find((reference) => {
          const value = record[reference.column];
          if (typeof value !== 'string' || value.length === 0) {
            return false;
          }
          const target = `${reference.targetTable}-${value}`;
          return (
            !idsByEntity.get(reference.targetTable)?.has(target) &&
            skippedIdsByEntity.get(reference.targetTable)?.has(target) === true
          );
        });
        if (!broken) {
          return true;
        }
        const packageRecordId = String(record.package_record_id);
        idsByEntity.get(entityType)?.delete(packageRecordId);
        const skipped = skippedIdsByEntity.get(entityType) ?? new Set<string>();
        skippedIdsByEntity.set(entityType, skipped);
        skipped.add(packageRecordId);
        dropped.add(`${entityType}:${packageRecordId}`);
        diagnostics.push({
          severity: 'warning',
          code: 'CSV_REFERENCED_ROW_SKIPPED',
          message:
            `${label} row ${sourceRow}: "${broken.column}" value "${String(record[broken.column])}" points at a ` +
            `${broken.targetTable} row that was skipped; the row was skipped.`,
          entityType,
          sourceRow,
          params: { feed: label, column: broken.column, value: String(record[broken.column]), target: broken.targetTable },
        });
        return false;
      });
      if (kept.length !== records.length) {
        built.set(entityType, kept);
        changed = true;
      }
    }
  }
  return dropped;
}

function rewriteReferences(
  built: Map<AmpEntityType, BuiltRecord[]>,
  idsByEntity: Map<AmpEntityType, Set<string>>,
  skippedIdsByEntity: Map<AmpEntityType, Set<string>>,
  diagnostics: CsvConversionDiagnostic[]
): void {
  for (const [entityType, records] of built) {
    const references = AMP_ENTITY_REFERENCES[entityType];
    for (const { record, sourceRow, label } of records) {
      for (const reference of references) {
        const value = record[reference.column];
        if (typeof value !== 'string' || value.length === 0) {
          continue;
        }
        const rewritten = `${reference.targetTable}-${value}`;
        if (idsByEntity.get(reference.targetTable)?.has(rewritten)) {
          record[reference.column] = rewritten;
        } else if (!reference.required && skippedIdsByEntity.get(reference.targetTable)?.has(rewritten)) {
          delete record[reference.column];
          diagnostics.push({
            severity: 'warning',
            code: 'CSV_REFERENCE_CLEARED',
            message:
              `${label} row ${sourceRow}: "${reference.column}" value "${value}" points at a ` +
              `${reference.targetTable} row that was skipped; the reference was cleared.`,
            entityType,
            sourceRow,
            params: { feed: label, column: reference.column, value, target: reference.targetTable },
          });
        } else {
          diagnostics.push({
            severity: 'warning',
            code: 'CSV_UNRESOLVED_REFERENCE',
            message:
              `${label} row ${sourceRow}: "${reference.column}" value "${value}" does not match ` +
              `any ${reference.targetTable} source_record_id; the value was left as-is.`,
            entityType,
            sourceRow,
            params: { feed: label, column: reference.column, value, target: reference.targetTable },
          });
        }
      }
    }
  }
}

// Export identifiers can occur on any retained feed as extra columns.
// Mapped identifiers are checked by their AMP target so a source row's own
// identity is never mistaken for an optional link.
// Spelling is ignored, so HaloPSA's asset_id and ticket_id are AssetId and TicketId.
const EXPORT_REFERENCE_COLUMNS: Record<string, string[]> = {
  assets: ['Config_RecID', 'AssetId', 'asset_package_record_id'],
  contracts: ['AGR_Header_RecID', 'AGR_Detail_RecID', 'ServiceItemId', 'ServiceItemRateId',
    'contract_id', 'contract_package_record_id', 'contract_line_package_record_id'],
  products: ['IV_Item_RecID', 'item_id', 'product_package_record_id'],
  tickets: ['SR_Service_RecID', 'TicketId', 'ticket_package_record_id'],
  ticket_comments: ['SR_Detail_RecID', 'TicketNoteId', 'TicketResponseId', 'action_id', 'ticket_comment_package_record_id'],
  time_entries: ['Time_RecID', 'TicketTimeEntryId', 'time_entry_package_record_id'],
  attachments: ['Doc_Attach_RecID', 'TicketAttachmentId', 'attachment_id', 'attachment_package_record_id'],
};

/** Shared normalization for the compatibility collector and streaming sink. */
function createRowConsumer(
  input: Omit<EntityRowsInput, 'rows'>, namespace: string, diagnostics: CsvConversionDiagnostic[],
  ids: { has(id: string): boolean; add(id: string): unknown },
  records: { push(record: BuiltRecord): unknown },
  customFieldValues: { push(record: AmpCustomFieldValueRecord): unknown },
  nextCustomFieldId: () => number,
  skipped: { add(id: string): unknown },
) {
  validateMapping(input);
  const { entityType, label, mapping } = input;
  const isExtensionKey = (key: string): boolean => key === AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY
    || key === AMP_BILLING_FREQUENCY_TEXT_EXTENSION_KEY
    || PRICE_EXTENSION_TARGETS.has(key) || Boolean(input.extensionColumns?.includes(key));
  const excluded = input.excludeRecordTypes ?? [];
  const excludedLinks = new Map<string, string>();
  for (const ref of AMP_ENTITY_REFERENCES[entityType]) {
    if (excluded.includes(ref.targetTable)) excludedLinks.set(spreadsheetKey(ref.column), ref.targetTable);
  }
  for (const target of excluded) {
    for (const column of EXPORT_REFERENCE_COLUMNS[target] ?? []) excludedLinks.set(spreadsheetKey(column), target);
  }
  // Match once per header and retain the export's spelling in diagnostics.
  const cleared = new Map<string, string>();
  const clearedNotes = new Map<string, { note: CsvConversionDiagnostic; count: number }>();
  for (const header of input.headers) {
    const mapped = Object.prototype.hasOwnProperty.call(mapping, header);
    const target = excludedLinks.size && excludedLinks.get(spreadsheetKey(mapped ? mapping[header] : header));
    if (target) {
      cleared.set(header, target);
      continue;
    }
    if (mapped || input.extensionColumns?.includes(header)) continue;
    diagnostics.push({
      severity: 'info',
      code: 'CSV_UNMAPPED_COLUMN',
      message: `${label}: column "${header}" was preserved as a custom field value and can be mapped to an asset-type field during configuration.`,
      entityType,
      params: { feed: label, column: header },
    });
  }

  // One note per column, added at its first row and recounted in place, so the
  // links neither crowd other findings out of the bounded list nor get crowded out.
  const noteCleared = (column: string, target: string): void => {
    let entry = clearedNotes.get(column);
    if (!entry) {
      entry = { note: { severity: 'warning', code: 'EXCLUDED_REFERENCE_CLEARED', message: '', entityType }, count: 0 };
      clearedNotes.set(column, entry);
      diagnostics.push(entry.note);
    }
    entry.count += 1;
    entry.note.message = `${label}: cleared "${column}" in ${entry.count} row(s) because ${target} was excluded.`;
    entry.note.params = { feed: label, column, target, count: entry.count };
  };

    let derivedRowIds = 0;

    let recordNumber = 0;
    return { consume(row: Record<string, string>) {
      recordNumber += 1;
      const sourceRow = fileRowOf(row) ?? recordNumber;
      let diagnosticColumn = '';
      const warn = (code: string, message: string, params: Record<string, string | number> = {}): void => {
        diagnostics.push({
          severity: 'warning',
          code,
          message: `${label} row ${sourceRow}: ${message}`,
          entityType,
          sourceRow,
          params: { feed: label, column: diagnosticColumn, ...params },
        });
      };

      const values = new Map<string, string>();
      for (const header of input.headers) {
        const raw = Object.prototype.hasOwnProperty.call(row, header) ? row[header] : undefined;
        if (typeof raw !== 'string') {
          continue;
        }
        // NUL survives neither SQLite text nor Postgres, so it cannot be part of the hashed content.
        const trimmed = raw.replace(/\u0000/g, '').trim();
        if (trimmed.length > 0) {
          values.set(header, trimmed);
        }
      }
      if (values.size === 0) {
        warn('CSV_EMPTY_ROW', 'the row has no values and was skipped.');
        return;
      }

      const record: Record<string, unknown> = {};
      const pendingMoney = new Map<string, { header: string; value: string }>();
      const invalidCurrencyColumns = new Set<string>();
      const leftover = new Map<string, string>();
      let carriedClientName: string | undefined;
      for (const [header, value] of values) {
        diagnosticColumn = header;
        const target = Object.prototype.hasOwnProperty.call(mapping, header) ? mapping[header] : undefined;
        const dropped = cleared.get(header);
        if (dropped) {
          noteCleared(header, dropped);
          continue;
        }
        if (!target) {
          leftover.set(header, value);
          continue;
        }
        if (target === FULL_NAME_COLUMN) {
          const split = splitFullName(value);
          if (!split) {
            warn(
              'CSV_INVALID_NAME',
              `"${value}" in column "${header}" could not be read as a name; the value was dropped.`
            );
            continue;
          }
          if (split.firstName && !record.first_name) {
            record.first_name = split.firstName;
          }
          if (split.lastName && !record.last_name) {
            record.last_name = split.lastName;
          }
          continue;
        }
        if (target === CLIENT_NAME_COLUMN) {
          carriedClientName = value;
          continue;
        }
        if (PRICE_EXTENSION_TARGETS.has(target)) {
          leftover.set(target, value);
          continue;
        }
        const transformed = input.transformValue
          ? input.transformValue(target, value, warn, header)
          : value;
        if (transformed === undefined) {
          continue;
        }
        if (TIMESTAMP_COLUMNS.includes(target)) {
          const normalized = normalizeTimestamp(transformed);
          if (normalized === undefined) {
            warn(
              'CSV_INVALID_TIMESTAMP',
              `"${transformed}" in column "${header}" is not a recognized timestamp; the value was dropped.`
            );
            continue;
          }
          record[target] = normalized;
        } else if (target === 'purchase_date') {
          const normalized = normalizeDateOnly(transformed);
          if (normalized === undefined) {
            warn(
              'CSV_INVALID_DATE',
              `"${transformed}" in column "${header}" is not a YYYY-MM-DD date; the value was dropped.`
            );
            continue;
          }
          record[target] = normalized;
        } else if (target in MONEY_COLUMN_CURRENCY) {
          // Parsed after the loop, once the row's currency cell is known.
          pendingMoney.set(target, { header, value: transformed });
        } else if (CURRENCY_COLUMNS.has(target)) {
          const code = normalizeCurrencyCode(transformed);
          if (code === undefined) {
            warn(
              'CSV_INVALID_CURRENCY',
              `"${transformed}" in column "${header}" is not a supported ISO 4217 currency code; amounts that depend on it were dropped.`
            );
            invalidCurrencyColumns.add(target);
            continue;
          }
          record[target] = code;
        } else if (target === 'billing_frequency') {
          leftover.set(AMP_BILLING_FREQUENCY_TEXT_EXTENSION_KEY, transformed);
          const frequency = normalizeContractBillingFrequency(transformed);
          if (frequency === undefined) {
            warn(
              'CSV_INVALID_BILLING_FREQUENCY',
              `"${transformed}" in column "${header}" is not a weekly, monthly, quarterly or annual billing frequency; the draft contract will be set to monthly.`,
              { value: transformed }
            );
            continue;
          }
          record[target] = frequency;
        } else if (target === 'duration_minutes') {
          const minutes = normalizeWholeNumber(transformed, 2147483647);
          if (minutes === undefined) {
            warn('CSV_INVALID_NUMBER', 'Expected a non-negative duration in minutes.');
            continue;
          }
          record[target] = minutes;
        } else if (target === 'lead_time_days') {
          const normalized = normalizeWholeNumber(transformed, MAX_LEAD_TIME_DAYS);
          if (normalized === undefined) {
            warn(
              'CSV_INVALID_NUMBER',
              `"${transformed}" in column "${header}" is not a whole number of days between 0 and ${MAX_LEAD_TIME_DAYS}; the value was dropped.`
            );
            continue;
          }
          record[target] = normalized;
        } else if (FLAG_COLUMNS.has(target)) {
          const normalized = normalizeBooleanFlag(transformed);
          if (normalized === undefined) {
            warn(
              'CSV_INVALID_FLAG',
              `"${transformed}" in column "${header}" is not a recognized boolean flag; the value was dropped.`
            );
            continue;
          }
          record[target] = normalized;
        } else {
          record[target] = transformed;
        }
      }

      for (const [column, fallback] of Object.entries(CURRENCY_FALLBACK)) {
        if (!(column in record) && !invalidCurrencyColumns.has(column)) {
          if (typeof record[fallback] === 'string') record[column] = record[fallback];
          else if (invalidCurrencyColumns.has(fallback)) invalidCurrencyColumns.add(column);
        }
      }

      let assumedCurrency: string | undefined;
      for (const [target, { header, value }] of pendingMoney) {
        diagnosticColumn = header;
        const currencyColumn = MONEY_COLUMN_CURRENCY[target];
        // Retain the original decimal when a vendor export lacks a usable currency.
        if (entityType === 'catalog_prices' && target === 'rate_minor' && !record.currency && !input.defaultCurrency) {
          leftover.set(AMP_PRICE_TEXT_EXTENSION_KEY, value);
          leftover.set(AMP_PRICE_ERROR_EXTENSION_KEY, 'currency_unresolved');
        }
        if (invalidCurrencyColumns.has(currencyColumn)) {
          warn('CSV_MONEY_DROPPED', `"${value}" in column "${header}" was dropped because its currency cell is invalid.`);
          continue;
        }
        const rowCurrency = typeof record[currencyColumn] === 'string' ? (record[currencyColumn] as string) : undefined;
        const currency = rowCurrency ?? input.defaultCurrency;
        if (currency === undefined) {
          warn(
            'CSV_MISSING_CURRENCY',
            `"${value}" in column "${header}" has no currency and no default currency is available to read its decimals; the value was dropped.`
          );
          continue;
        }
        const parsed = parseMoneyToMinorUnits(value, currency, input.decimalMark);
        if (parsed.ok === false) {
          warn(
            parsed.reason === 'ambiguous' ? 'CSV_AMBIGUOUS_VALUE' : 'CSV_INVALID_MONEY',
            `"${value}" in column "${header}" is not a valid ${currency} amount: ${MONEY_FAILURE_MESSAGES[parsed.reason]}; the value was dropped.`
          );
          continue;
        }
        record[target] = parsed.minor;
        if (rowCurrency === undefined) {
          assumedCurrency = currency;
        }
      }

      if (carriedClientName !== undefined) {
        leftover.set(AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY, carriedClientName);
      }

      // The validator refuses the whole package over one oversized text; shorten it and say so.
      for (const [column, value] of Object.entries(record)) {
        if (typeof value !== 'string' || column.endsWith('_id')) continue;
        const shortened = truncateUtf8(value, AMP_LIMITS.textBytes);
        if (shortened !== value) {
          record[column] = shortened;
          diagnosticColumn = column;
          warn(
            'CSV_TEXT_TRUNCATED',
            `"${column}" is ${Buffer.byteLength(value, 'utf8')} bytes, over the ${AMP_LIMITS.textBytes}-byte text limit; it was shortened.`,
            { bytes: Buffer.byteLength(value, 'utf8'), limit: AMP_LIMITS.textBytes }
          );
        }
      }

      let sourceRecordId = record.source_record_id;
      if (typeof sourceRecordId !== 'string' || sourceRecordId.length === 0) {
        sourceRecordId = `row-${recordNumber}`;
        record.source_record_id = sourceRecordId;
        derivedRowIds += 1;
      }

      const missing = requiredColumns(entityType).filter((column) => isEmptyValue(record[column]));
      const anyOf = REQUIRED_ANY_OF_COLUMNS[entityType];
      const anyOfMissing = anyOf !== undefined && anyOf.every((column) => isEmptyValue(record[column]));
      if (missing.length > 0 || anyOfMissing) {
        const missingColumns = anyOfMissing && anyOf ? [...missing, ...anyOf] : missing;
        warn(
          'CSV_MISSING_REQUIRED',
          `required column(s) ${missingColumns.join(', ')} are missing; the row was skipped.`,
          { columns: missingColumns.join(', ') }
        );
        skipped.add(`${entityType}-${String(sourceRecordId)}`);
        return;
      }

      const packageRecordId = `${entityType}-${String(sourceRecordId)}`;
      if (ids.has(packageRecordId)) {
        warn(
          'CSV_DUPLICATE_RECORD',
          `source_record_id "${String(sourceRecordId)}" repeats an earlier ${entityType} row; the row was skipped.`
        );
        return;
      }
      ids.add(packageRecordId);
      record.package_record_id = packageRecordId;
      record.external_identifier_namespace = namespace;

      for (const [header, value] of leftover) {
        if (isExtensionKey(header)) continue;
        const valueJson = JSON.stringify(value);
        if (Buffer.byteLength(valueJson, 'utf8') > AMP_LIMITS.extensionJsonBytes) {
          warn('CSV_CUSTOM_FIELD_TOO_LARGE', `unmapped column "${header}" exceeds the ${AMP_LIMITS.extensionJsonBytes}-byte custom field value limit and was dropped.`);
          continue;
        }
        customFieldValues.push({
          package_record_id: `cfv-${nextCustomFieldId()}`,
          entity_type: entityType,
          entity_package_record_id: packageRecordId,
          field_name: header,
          value_json: valueJson,
        });
      }
      const extensionValues = new Map([...leftover].filter(([key]) => isExtensionKey(key)));
      if (assumedCurrency !== undefined) {
        extensionValues.set(AMP_ASSUMED_CURRENCY_EXTENSION_KEY, assumedCurrency);
      }
      if (extensionValues.size > 0) {
        const json = JSON.stringify(Object.fromEntries(extensionValues));
        const bytes = Buffer.byteLength(json, 'utf8');
        if (bytes > AMP_LIMITS.extensionJsonBytes) {
          warn(
            'CSV_EXTENSION_TOO_LARGE',
            `unmapped columns serialize to ${bytes} bytes, over the ${AMP_LIMITS.extensionJsonBytes}-byte extension_json limit; they were dropped.`
          );
        } else {
          record.extension_json = json;
        }
      }

      records.push({ record, sourceRow, label });
    }, finish() {
    if (derivedRowIds > 0) {
      diagnostics.push({
        severity: 'info',
        code: 'CSV_ROW_NUMBER_IDS',
        message:
          `${label}: source_record_id was not mapped for ${derivedRowIds} row(s); ` +
          '1-based data row numbers were used. Keep this export file unchanged so the derived ids stay stable.',
        entityType,
        params: { feed: label, count: derivedRowIds },
      });
    }
    } };
}

export type StreamingEntityRowsInput = Omit<EntityRowsInput, 'rows'> & {
  rows: Iterable<Record<string, string>> | AsyncIterable<Record<string, string>>;
};

/** Only the current batch lives in JS; identity/origin lookups live on disk. */
export async function appendEntityRows(
  builder: AmpPackageBuilder, inputs: Iterable<StreamingEntityRowsInput> | AsyncIterable<StreamingEntityRowsInput>, namespace: string,
  diagnostics: CsvConversionDiagnostic[], excludeRecordTypes?: readonly string[],
  externalIdentifierTypes: readonly AmpEntityType[] = [],
): Promise<Record<string, number>> {
  const db = builder.stagingDatabase;
  db.exec('CREATE TEMP TABLE row_origins (sequence INTEGER PRIMARY KEY, entity TEXT, id TEXT, source_row INTEGER, label TEXT, UNIQUE(entity, id))');
  db.exec('CREATE TEMP TABLE skipped_ids (entity TEXT, id TEXT, UNIQUE(entity, id))');
  const lookup = db.prepare('SELECT 1 FROM row_origins WHERE entity = ? AND id = ?');
  const origin = db.prepare('INSERT INTO row_origins (entity, id, source_row, label) VALUES (?, ?, ?, ?)');
  const skipLookup = db.prepare('SELECT 1 FROM skipped_ids WHERE entity = ? AND id = ?');
  const skipInsert = db.prepare('INSERT OR IGNORE INTO skipped_ids (entity, id) VALUES (?, ?)');
  let customFieldId = 0;
  const rowCounts: Record<string, number> = {};
  for await (const input of inputs) {
    const table = input.entityType;
    rowCounts[table] ??= 0;
    let batch: Record<string, unknown>[] = [], custom: Record<string, unknown>[] = [];
    const flush = () => {
      builder.appendRows(table, batch);
      builder.appendRows('custom_field_values', custom);
      batch = []; custom = [];
    };
    const consumer = createRowConsumer({ ...input, excludeRecordTypes }, namespace, diagnostics,
      { has: id => Boolean(lookup.get(table, id)), add: () => undefined },
      { push: ({ record, sourceRow, label }) => {
        origin.run(table, record.package_record_id, sourceRow, label);
        batch.push(record); rowCounts[table] += 1;
        if (batch.length >= 500) flush();
      } },
      { push: record => { custom.push(record as unknown as Record<string, unknown>); if (custom.length >= 500) { builder.appendRows('custom_field_values', custom); custom = []; } } },
      () => ++customFieldId,
      { add: id => skipInsert.run(table, id) });
    for await (const row of input.rows) consumer.consume(row);
    consumer.finish();
    flush();
  }
  // A row whose required reference points at a skipped row cannot be written
  // either; dropping it can orphan further rows, so this repeats until stable.
  let changed = true;
  while (changed) {
    changed = false;
    for (const table of Object.keys(rowCounts) as AmpEntityType[]) {
      const required = AMP_ENTITY_REFERENCES[table].filter(reference => reference.required);
      if (!required.length) continue;
      const deleteRow = db.prepare(`DELETE FROM ${table} WHERE package_record_id = ?`);
      const deleteCustom = db.prepare('DELETE FROM custom_field_values WHERE entity_type = ? AND entity_package_record_id = ?');
      const deleteOrigin = db.prepare('DELETE FROM row_origins WHERE entity = ? AND id = ?');
      for (const reference of required) {
        let after = 0;
        const select = db.prepare(
          `SELECT r.package_record_id AS id, o.sequence AS origin_sequence, o.source_row AS origin_source_row, o.label AS origin_label, r."${reference.column}" AS value ` +
          `FROM row_origins o JOIN ${table} r ON r.package_record_id = o.id ` +
          `WHERE o.entity = ? AND o.sequence > ? AND r."${reference.column}" IS NOT NULL AND r."${reference.column}" != '' ORDER BY o.sequence LIMIT 500`
        );
        for (;;) {
          const batch = select.all(table, after) as Record<string, unknown>[];
          if (!batch.length) break;
          db.exec('BEGIN');
          try {
            for (const row of batch) {
              after = Number(row.origin_sequence);
              const value = String(row.value);
              const targetId = `${reference.targetTable}-${value}`;
              if (lookup.get(reference.targetTable, targetId) || !skipLookup.get(reference.targetTable, targetId)) continue;
              deleteRow.run(row.id);
              deleteCustom.run(table, row.id);
              deleteOrigin.run(table, row.id);
              skipInsert.run(table, row.id);
              rowCounts[table] -= 1;
              changed = true;
              diagnostics.push({
                severity: 'warning', code: 'CSV_REFERENCED_ROW_SKIPPED',
                message: `${row.origin_label} row ${row.origin_source_row}: "${reference.column}" value "${value}" points at a ${reference.targetTable} row that was skipped; the row was skipped.`,
                entityType: table, sourceRow: Number(row.origin_source_row),
                params: { feed: String(row.origin_label), column: reference.column, value, target: reference.targetTable },
              });
            }
            db.exec('COMMIT');
          } catch (error) { db.exec('ROLLBACK'); throw error; }
        }
      }
    }
  }
  // Preserve the old table/row/reference diagnostic ordering while updating
  // bounded batches. Rewriting only starts after every source file is present.
  for (const table of Object.keys(rowCounts) as AmpEntityType[]) {
    const references = AMP_ENTITY_REFERENCES[table];
    if (!references.length) continue;
    let after = 0;
    const select = db.prepare(`SELECT r.*, o.sequence AS origin_sequence, o.source_row AS origin_source_row, o.label AS origin_label FROM row_origins o JOIN ${table} r ON r.package_record_id = o.id WHERE o.entity = ? AND o.sequence > ? ORDER BY o.sequence LIMIT 500`);
    const updates = references.map(ref => db.prepare(`UPDATE ${table} SET "${ref.column}" = ? WHERE package_record_id = ?`));
    const clears = references.map(ref => db.prepare(`UPDATE ${table} SET "${ref.column}" = NULL WHERE package_record_id = ?`));
    for (;;) {
      const batch = select.all(table, after) as Record<string, unknown>[];
      if (!batch.length) break;
      db.exec('BEGIN');
      try {
        for (const row of batch) {
          after = Number(row.origin_sequence);
          for (const [index, reference] of references.entries()) {
            const value = row[reference.column];
            if (typeof value !== 'string' || !value.length) continue;
            const rewritten = `${reference.targetTable}-${value}`;
            if (lookup.get(reference.targetTable, rewritten)) {
              updates[index].run(rewritten, row.package_record_id);
            } else if (!reference.required && skipLookup.get(reference.targetTable, rewritten)) {
              clears[index].run(row.package_record_id);
              diagnostics.push({
                severity: 'warning', code: 'CSV_REFERENCE_CLEARED',
                message: `${row.origin_label} row ${row.origin_source_row}: "${reference.column}" value "${value}" points at a ${reference.targetTable} row that was skipped; the reference was cleared.`,
                entityType: table, sourceRow: Number(row.origin_source_row),
                params: { feed: String(row.origin_label), column: reference.column, value, target: reference.targetTable },
              });
            } else {
              diagnostics.push({
                severity: 'warning', code: 'CSV_UNRESOLVED_REFERENCE',
                message: `${row.origin_label} row ${row.origin_source_row}: "${reference.column}" value "${value}" does not match any ${reference.targetTable} source_record_id; the value was left as-is.`,
                entityType: table, sourceRow: Number(row.origin_source_row),
                params: { feed: String(row.origin_label), column: reference.column, value, target: reference.targetTable },
              });
            }
          }
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  }
  // Last, so a row dropped above never leaves an identifier behind.
  for (const table of externalIdentifierTypes) {
    if (!rowCounts[table]) continue;
    let after = 0;
    const select = db.prepare(
      'SELECT o.sequence AS sequence, r.package_record_id AS id, r.external_identifier_namespace AS namespace, r.source_record_id AS value ' +
      `FROM row_origins o JOIN ${table} r ON r.package_record_id = o.id WHERE o.entity = ? AND o.sequence > ? ORDER BY o.sequence LIMIT 500`
    );
    for (;;) {
      const batch = select.all(table, after) as Record<string, unknown>[];
      if (!batch.length) break;
      after = Number(batch[batch.length - 1].sequence);
      builder.appendRows('external_identifiers', batch.map(row => ({
        package_record_id: `ext-${String(row.id)}`, entity_type: table, entity_package_record_id: row.id,
        namespace: row.namespace, value: row.value,
      })));
    }
  }
  return rowCounts;
}
