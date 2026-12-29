/**
 * What the columns of a single spreadsheet may be mapped to. Data and pure rules only, for the browser's mapping step,
 * the job endpoint and the converter alike, so that all three agree on them.
 */
import type { CsvDecimalMark } from '@alga-psa/core/csvValues';
import { AMP_ENTITY_REFERENCES, AMP_TABLE_COLUMNS, type AmpEntityType } from '@alga-psa/migration-spec';
import { normalizeCurrencyCode, parseMoneyToMinorUnits, type MoneyParseFailure } from './values';

/** Columns the converter derives itself; mapping onto them is a config error. */
export const DERIVED_COLUMNS: readonly string[] = ['package_record_id', 'external_identifier_namespace', 'extension_json'];

/**
 * Mapping targets the engine derives from source data rather than copying
 * verbatim. They are not AMP columns, so they are valid only where the engine
 * knows how to expand them.
 */
export const FULL_NAME_COLUMN = 'full_name';
export const CLIENT_NAME_COLUMN = 'client_name';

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
export const CURRENCY_FALLBACK: Readonly<Record<string, string>> = { cost_currency: 'price_currency' };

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

function requiredColumns(entityType: AmpEntityType): string[] {
  // Catalog price rows may reach the price-book planner without an item key;
  // it reports the source-row error there instead of dropping it in conversion.
  if (entityType === 'catalog_prices') return [...(REQUIRED_TEXT_COLUMNS[entityType] ?? [])];
  const references = AMP_ENTITY_REFERENCES[entityType]
    .filter((reference) => reference.required)
    .map((reference) => reference.column);
  return [...(REQUIRED_TEXT_COLUMNS[entityType] ?? []), ...references];
}

export interface SpreadsheetMappingTarget {
  value: string;
  required: boolean;
  /** Cells hold decimal amounts, which the converter turns into minor units. */
  money?: true;
  /** Names a record of another type. One spreadsheet holds one type, so such a link never finds its record. */
  link?: true;
}

/** Every field a column of a spreadsheet of this record type may go to. */
export function spreadsheetMappingTargets(entityType: AmpEntityType): SpreadsheetMappingCatalogue {
  const required = requiredColumns(entityType);
  const links = new Set(AMP_ENTITY_REFERENCES[entityType]
    .filter((reference) => reference.targetTable !== entityType)
    .map((reference) => reference.column));
  const targets: SpreadsheetMappingTarget[] = [
    ...(entityType === 'contacts' ? [FULL_NAME_COLUMN, CLIENT_NAME_COLUMN] : []),
    ...AMP_TABLE_COLUMNS[entityType].filter((column) => !DERIVED_COLUMNS.includes(column)),
  ].map((value) => ({
    value,
    required: required.includes(value),
    ...(Object.hasOwn(MONEY_COLUMN_CURRENCY, value) ? { money: true as const } : {}),
    ...(links.has(value) ? { link: true as const } : {}),
  }));
  const rowAnyOf = REQUIRED_ANY_OF_COLUMNS[entityType];
  const anyOf = rowAnyOf ? [[...rowAnyOf, ...(entityType === 'contacts' ? [FULL_NAME_COLUMN] : [])]] : [];
  return { targets, required, anyOf };
}

export interface SpreadsheetMappingCatalogue {
  targets: SpreadsheetMappingTarget[];
  required: string[];
  anyOf: string[][];
}

export type SpreadsheetMappingProblem =
  | { code: 'unknown_header'; header: string }
  | { code: 'unknown_target'; header: string; target: string }
  | { code: 'duplicate_target'; header: string; target: string }
  | { code: 'missing_required'; targets: string[] }
  | { code: 'malformed_mapping' | 'mapping_too_large' };

export function validateSpreadsheetMapping(
  entityType: AmpEntityType, headers: readonly string[], mapping: Readonly<Record<string, string>>,
): SpreadsheetMappingProblem[] {
  const { targets, anyOf } = spreadsheetMappingTargets(entityType);
  const allowed = new Set(targets.map(({ value }) => value));
  const source = new Set(headers);
  const mapped = new Set<string>();
  const problems: SpreadsheetMappingProblem[] = [];
  for (const [header, target] of Object.entries(mapping)) {
    if (!source.has(header)) problems.push({ code: 'unknown_header', header });
    if (!allowed.has(target)) problems.push({ code: 'unknown_target', header, target });
    if (!source.has(header) || !allowed.has(target)) continue;
    if (mapped.has(target)) problems.push({ code: 'duplicate_target', header, target });
    mapped.add(target);
  }
  for (const { value, required } of targets) {
    if (required && !mapped.has(value)) problems.push({ code: 'missing_required', targets: [value] });
  }
  for (const group of anyOf) {
    if (!group.some((value) => mapped.has(value))) problems.push({ code: 'missing_required', targets: group });
  }
  return problems;
}

export type MoneyCellReading =
  | { ok: true; minor: number; currency: string }
  | { ok: false; reason: MoneyParseFailure | 'no_currency' };

/**
 * How the converter will read the amount in one cell under this mapping, so that the mapping step can show it before
 * the import starts. The amount itself goes through the converter's own parser.
 */
export function readMoneyCell(
  row: Readonly<Record<string, string>>, header: string, mapping: Readonly<Record<string, string>>,
  options: { defaultCurrency?: string; decimalMark?: CsvDecimalMark },
): MoneyCellReading {
  /** Null for a currency nobody knows; undefined when the row names none. */
  const currencyIn = (column: string | undefined): string | null | undefined => {
    const codes = Object.keys(row)
      .filter((name) => column !== undefined && Object.hasOwn(mapping, name) && mapping[name] === column && row[name].trim())
      .map((name) => normalizeCurrencyCode(row[name]));
    return codes.includes(undefined) ? null : codes.at(-1);
  };
  const column = MONEY_COLUMN_CURRENCY[mapping[header]];
  const named = currencyIn(column);
  const own = named === undefined ? currencyIn(CURRENCY_FALLBACK[column]) : named;
  if (own === null) return { ok: false, reason: 'currency' };
  const currency = own ?? options.defaultCurrency;
  if (currency === undefined) return { ok: false, reason: 'no_currency' };
  const parsed = parseMoneyToMinorUnits(row[header].trim(), currency, options.decimalMark);
  if (parsed.ok === false) return parsed;
  return { ...parsed, currency };
}
