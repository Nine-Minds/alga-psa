import { readCsvDecimal, readDayFirstDate, type CsvDecimalMark } from '@alga-psa/core/csvValues';
import {
  AMP_COST_ERROR_EXTENSION_KEY,
  AMP_COST_TEXT_EXTENSION_KEY,
  AMP_PRICE_ERROR_EXTENSION_KEY,
  AMP_PRICE_TEXT_EXTENSION_KEY,
} from '@alga-psa/migration-spec';
import type { CsvConversionDiagnostic, EntityRowsInput, StreamingEntityRowsInput } from './engine';
import {
  describePriceBookMonetaryDestinations,
  isPriceBookTarget,
  priceColumnCurrency,
  type PriceBookMonetaryDestination,
} from './mapping';
import { fileRowOf, withFileRow } from './fileRows';
import type { StreamingSheet } from './parse';
import { normalizeCurrencyCode, normalizeDateOnly, parseMoneyToMinorUnits, ungroupThousands } from './values';

/**
 * Expands one price book spreadsheet into the AMP entity streams the existing
 * pipeline understands (plan §4.1):
 *  - `products` / `services` create items or match existing ones (no price on them);
 *  - `catalog_prices` carries one record per price cell, applied at the price book date.
 *
 * Streams are built from canonical-named synthetic rows with an identity
 * mapping, so the CSV engine does all value normalization. Every synthetic row
 * carries an explicit source id built from its row in the file, whose header row
 * is 1 (`row-<n>`; prices `row-<n>-<CCY|DEFAULT>`), so the preview and the report
 * name the row the operator sees, whichever rows were skipped.
 */

export interface PriceBookExpandOptions {
  label: string;
  /** Offset for records without a row in a file when expanding a bounded slice. */
  sourceRowOffset?: number;
  /** Job currency (or the tenant default); used for a blank currency cell. Explicit, never an assumption marker. */
  defaultCurrency?: string;
  /** How the file writes decimals. A decimal point by default. */
  decimalMark?: CsvDecimalMark;
  /** Receives warnings carrying original row numbers. */
  diagnostics?: CsvConversionDiagnostic[];
  /** Enable marketplace extended targets (wholesale cost, suggested retail reference, supplier offer metadata). */
  includeMarketplace?: boolean;
}

export interface MarketplaceSpreadsheetSellPriceCell {
  header: string;
  currency: string | null;
  amountText: string;
  error: string | null;
}

export interface MarketplaceSpreadsheetRow {
  sourceRow: number;
  /** Counts the rows with data, from 1. An offer without a usable code or name is known by it, so it must not change. */
  dataRow: number;
  itemRef: string | null;
  sku: string | null;
  name: string | null;
  vendorName: string | null;
  offerCode: string | null;
  offerName: string | null;
  billingTerm: string | null;
  commitmentTerm: string | null;
  unitOfMeasure: string | null;
  effectiveDate: string | null;
  effectiveDateError: string | null;
  wholesaleCost: string | null;
  wholesaleCostRaw: string | null;
  wholesaleCostError: string | null;
  wholesaleCurrency: string | null;
  wholesaleCurrencyError: string | null;
  suggestedRetail: string | null;
  suggestedRetailRaw: string | null;
  suggestedRetailError: string | null;
  suggestedRetailCurrency: string | null;
  sellPrices: MarketplaceSpreadsheetSellPriceCell[];
}

export interface MarketplaceSpreadsheetExtraction {
  monetaryDestinations: PriceBookMonetaryDestination[];
  rows: MarketplaceSpreadsheetRow[];
}

const SOURCE_ID = '__source_id';

type ItemKind = 'product' | 'service';

function kindFromCell(value: string | undefined): ItemKind | undefined {
  const text = value?.trim().toLowerCase();
  if (!text) return undefined;
  if (text.startsWith('prod')) return 'product';
  if (text.startsWith('serv')) return 'service';
  return undefined;
}

type Stream = { headers: Set<string>; rows: Array<Record<string, string>> };

function newStream(): Stream {
  return { headers: new Set([SOURCE_ID]), rows: [] };
}

function pushRow(stream: Stream, row: Record<string, string | undefined>, sourceRow: number): void {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value !== undefined && value !== '') {
      clean[key] = value;
      stream.headers.add(key);
    }
  }
  stream.rows.push(withFileRow(clean, sourceRow));
}

function toInput(
  entityType: EntityRowsInput['entityType'],
  label: string,
  stream: Stream,
  defaultCurrency: string | undefined,
  extra: Record<string, string> = {}
): EntityRowsInput[] {
  if (stream.rows.length === 0) return [];
  const headers = [...stream.headers];
  const mapping: Record<string, string> = {};
  for (const header of headers) {
    mapping[header] = header === SOURCE_ID ? 'source_record_id' : (extra[header] ?? header);
  }
  return [{ entityType, label, headers, rows: stream.rows, mapping, defaultCurrency }];
}

export function expandPriceBookSheet(
  sheet: { headers: string[]; rows: Array<Record<string, string>> },
  mapping: Record<string, string>,
  options: PriceBookExpandOptions
): EntityRowsInput[] {
  const { label, defaultCurrency, diagnostics } = options;
  const targetHeaders = new Map<string, string[]>();
  for (const [header, target] of Object.entries(mapping)) {
    if (!isPriceBookTarget(target, { includeMarketplace: options.includeMarketplace })) {
      throw new Error(`${label}: mapping target "${target}" is not a price book column.`);
    }
    if (!sheet.headers.includes(header)) {
      throw new Error(`${label}: mapped source column "${header}" is not present in the file header (${sheet.headers.join(', ')}).`);
    }
    targetHeaders.set(target, [...(targetHeaders.get(target) ?? []), header]);
  }
  const priceColumns = [...targetHeaders.keys()].filter((target) => priceColumnCurrency(target) !== null);

  const warn = (sourceRow: number, code: string, message: string, column?: string) =>
    diagnostics?.push({
      severity: 'warning', code, message: `${label} row ${sourceRow}: ${message}`,
      ...(column === undefined ? {} : { sourceRow, params: { column } }),
    });

  const products = newStream();
  const services = newStream();
  const prices = newStream();

  sheet.rows.forEach((row, index) => {
    const n = fileRowOf(row) ?? (options.sourceRowOffset ?? 0) + index + 1;
    const cell = (target: string): string | undefined => {
      for (const header of targetHeaders.get(target) ?? []) {
        const value = row[header];
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
      }
      return undefined;
    };

    // A field may be fed by more than one mapped column. `cell` takes the first
    // populated value, which is convenient for prices but would hide a
    // contradiction for an identifying field. Surface every disagreement.
    const identifyingValues = (target: string): string[] => (targetHeaders.get(target) ?? [])
      .flatMap((header) => {
        const value = row[header];
        return typeof value === 'string' && value.trim().length > 0 ? [value.trim()] : [];
      });
    const identifyingConflict = (['item_ref', 'sku', 'name', 'item_kind', 'service_type'] as const)
      .map((target) => {
        const values = identifyingValues(target);
        return { target, values: [...new Set(values)] };
      })
      .find((entry) => entry.values.length > 1);
    const identifierConflict = identifyingConflict
      ? `${identifyingConflict.target} columns disagree: ${identifyingConflict.values.join(' / ')}`
      : undefined;

    const itemRef = cell('item_ref');
    const sku = cell('sku');
    const name = cell('name');
    const kindCell = cell('item_kind');
    const explicitKind = kindFromCell(kindCell);
    if (kindCell && !explicitKind) {
      warn(n, 'CSV_INVALID_ITEM_KIND', `"${kindCell}" is not a recognized item type (product or service); it was inferred from the row.`);
    }
    if (!itemRef && !sku && !name) {
      warn(n, 'CSV_MISSING_REQUIRED', 'required column(s) item_ref, sku, name are all missing; the price row will be reported without applying it.');
    }
    const kind: ItemKind = explicitKind ?? (sku ? 'product' : 'service');
    const sourceId = `row-${n}`;
    const itemRecordCreated = !itemRef && Boolean(name);
    let refusedCost: { text: string; reason: string } | undefined;

    if (itemRecordCreated) {
      if (kind === 'product') {
        const cost = cell('cost');
        const costCurrencyText = cell('cost_currency');
        const costCurrency = costCurrencyText ? normalizeCurrencyCode(costCurrencyText) : defaultCurrency;
        if (cost && costCurrency) {
          const parsed = parseMoneyToMinorUnits(cost, costCurrency, options.decimalMark);
          if ('reason' in parsed) refusedCost = { text: cost, reason: parsed.reason };
        }
        pushRow(products, {
          [SOURCE_ID]: sourceId,
          name,
          sku,
          category_name: cell('category'),
          unit_of_measure: cell('unit_of_measure'),
          cost_minor: cost,
          cost_currency: costCurrencyText,
          description: cell('description'),
          is_active: cell('is_active'),
        }, n);
      } else {
        pushRow(services, {
          [SOURCE_ID]: sourceId,
          name,
          sku,
          service_type_name: cell('service_type'),
          category_name: cell('category'),
          unit_of_measure: cell('unit_of_measure'),
          description: cell('description'),
          is_active: cell('is_active'),
        }, n);
      }
    }

    const rowCurrencyText = cell('currency');
    const rowCurrency = rowCurrencyText ? normalizeCurrencyCode(rowCurrencyText) : undefined;

    // (price text, currency | error, suffix) per price cell.
    const cells: Array<{ text: string; header?: string; currency?: string; error?: string; suffix: string }> = [];
    const genericHeaders = targetHeaders.get('price') ?? [];
    const genericValues = genericHeaders.flatMap((header, index) => {
      const text = row[header];
      return typeof text === 'string' && text.trim().length > 0
        ? [{ text: text.trim(), header, sourceIndex: index + 1 }]
        : [];
    });
    if (genericValues.length > 1) {
      warn(n, 'CSV_CONFLICTING_PRICE_COLUMNS', `${genericValues.map(({ text }) => text).join(' / ')} are both mapped to Price; both values are preserved and the duplicate price rows will be blocked for resolution.`);
    }
    for (const [index, value] of genericValues.entries()) {
      if (rowCurrencyText && !rowCurrency) {
        cells.push({ text: value.text, header: value.header, error: genericValues.length > 1 ? 'price_columns_conflict' : 'currency_unsupported', suffix: `DEFAULT-${index + 1}` });
      } else {
        const currency = rowCurrency ?? defaultCurrency;
        cells.push(currency
          ? { text: value.text, header: value.header, currency, error: genericValues.length > 1 ? 'price_columns_conflict' : undefined, suffix: genericValues.length === 1 ? rowCurrency ?? 'DEFAULT' : `DEFAULT-${index + 1}` }
          : { text: value.text, header: value.header, error: genericValues.length > 1 ? 'price_columns_conflict' : 'currency_unresolved', suffix: `DEFAULT-${index + 1}` });
      }
    }
    const generic = genericValues[0]?.text;
    for (const target of priceColumns) {
      const currency = priceColumnCurrency(target) as string;
      const headers = targetHeaders.get(target) ?? [];
      const populated = headers.flatMap((header, index) => {
        const text = row[header];
        return typeof text === 'string' && text.trim().length > 0
          ? [{ text: text.trim(), header, currency, sourceIndex: index + 1 }]
          : [];
      });
      if (populated.length > 1) {
        warn(n, 'CSV_CONFLICTING_PRICE_COLUMNS', `${populated.map(({ text }) => text).join(' / ')} are both mapped to ${currency}; both values are preserved and the duplicate price rows will be blocked for resolution.`);
      }
      cells.push(...populated.map(({ text, header, sourceIndex }) => ({
        text,
        header,
        currency,
        suffix: populated.length === 1
          ? generic !== undefined && rowCurrency === currency ? `${currency}-COLUMN-${sourceIndex}` : currency
          : `${currency}-${sourceIndex}`,
      })));
    }

    const cellsByCurrency = new Map<string, Array<(typeof cells)[number]>>();
    for (const priceCell of cells) {
      if (!priceCell.currency) continue;
      cellsByCurrency.set(priceCell.currency, [...(cellsByCurrency.get(priceCell.currency) ?? []), priceCell]);
    }
    for (const currencyCells of cellsByCurrency.values()) {
      if (currencyCells.length > 1) {
        for (const priceCell of currencyCells) priceCell.error = 'price_columns_conflict';
      }
    }
    const usedSuffixes = new Set<string>();
    for (const [index, priceCell] of cells.entries()) {
      if (usedSuffixes.has(priceCell.suffix)) priceCell.suffix = `${priceCell.suffix}-COLUMN-${index + 1}`;
      usedSuffixes.add(priceCell.suffix);
    }

    if (identifierConflict) {
      warn(n, 'CSV_CONFLICTING_IDENTIFIER_COLUMNS', `${identifierConflict}; the row will be reported as a conflict and no price will be written.`);
      if (cells.length === 0) {
        cells.push({ text: identifierConflict, error: 'identifier_columns_conflict', suffix: 'CONFLICT' });
      } else {
        for (const priceCell of cells) {
          priceCell.error = 'identifier_columns_conflict';
          priceCell.text = identifierConflict;
        }
      }
    }

    if (cells.length === 0 && (itemRef || sku || name)) {
      // Keep an item-only row visible in the report. The worker creates or
      // matches the item but deliberately does not write a price.
      cells.push({ text: '', error: 'price_missing', suffix: 'NO_PRICE' });
    } else if (cells.length === 0) {
      warn(n, 'CSV_MISSING_REQUIRED', 'the row has no price and creates no item; it was skipped.');
    }

    for (const [index, priceCell] of cells.entries()) {
      let error = priceCell.error;
      let amount: string | undefined;
      if (priceCell.currency) {
        const parsed = parseMoneyToMinorUnits(priceCell.text, priceCell.currency, options.decimalMark);
        if (parsed.ok) amount = priceCell.text;
        else if (!error && 'reason' in parsed) error = parsed.reason;
      }
      if (error === 'ambiguous') {
        warn(n, 'CSV_AMBIGUOUS_VALUE', `price "${priceCell.text}" can mean a decimal number or thousands; the row will be reported as invalid.`, priceCell.header);
      } else if (error && error !== 'price_missing' && error !== 'price_columns_conflict') {
        warn(n, 'CSV_INVALID_PRICE', `price "${priceCell.text}" could not be read (${error}); the row will be reported as invalid.`);
      }
      pushRow(prices, {
        [SOURCE_ID]: `${sourceId}-${priceCell.suffix}`,
        product_package_record_id: itemRecordCreated && kind === 'product' ? sourceId : undefined,
        service_package_record_id: itemRecordCreated && kind === 'service' ? sourceId : undefined,
        item_kind: explicitKind ?? (itemRef ? undefined : kind),
        item_ref: itemRef,
        sku,
        name,
        service_type_name: kind === 'service' ? cell('service_type') : undefined,
        currency: error === 'currency_unresolved' || error === 'currency_unsupported' ? undefined : priceCell.currency,
        rate_minor: amount,
        [AMP_PRICE_TEXT_EXTENSION_KEY]: error ? priceCell.text : undefined,
        [AMP_PRICE_ERROR_EXTENSION_KEY]: error,
        // The preview shows price rows, so the first one of the item carries what is wrong with its cost.
        [AMP_COST_TEXT_EXTENSION_KEY]: index === 0 ? refusedCost?.text : undefined,
        [AMP_COST_ERROR_EXTENSION_KEY]: index === 0 ? refusedCost?.reason : undefined,
      }, n);
    }
  });

  const priceExtensions = {
    [AMP_PRICE_TEXT_EXTENSION_KEY]: AMP_PRICE_TEXT_EXTENSION_KEY,
    [AMP_PRICE_ERROR_EXTENSION_KEY]: AMP_PRICE_ERROR_EXTENSION_KEY,
    [AMP_COST_TEXT_EXTENSION_KEY]: AMP_COST_TEXT_EXTENSION_KEY,
    [AMP_COST_ERROR_EXTENSION_KEY]: AMP_COST_ERROR_EXTENSION_KEY,
  };
  return [
    ...toInput('products', label, products, defaultCurrency),
    ...toInput('services', label, services, defaultCurrency),
    // Prices never assume a currency: it is explicit per cell, so no default is passed.
    ...toInput('catalog_prices', label, prices, undefined, priceExtensions),
  ].map((input) => ({ ...input, decimalMark: options.decimalMark }));
}

/**
 * Discover synthetic headers once, then replay the source for each entity.
 * Only one source row and its expanded price cells live in memory. Replaying
 * preserves the collecting adapter's entity/row order and sparse header union,
 * including diagnostic source-row numbering. Identities are indexed on disk by
 * appendEntityRows, shared with every other CSV producer.
 */
export async function* streamPriceBookInputs(
  sheet: StreamingSheet,
  mapping: Record<string, string>,
  options: PriceBookExpandOptions,
): AsyncGenerator<StreamingEntityRowsInput> {
  // Validate the mapping even for an empty file.
  expandPriceBookSheet({ headers: sheet.headers, rows: [] }, mapping, options);
  const templates = new Map<EntityRowsInput['entityType'], EntityRowsInput>();
  let offset = 0;
  for await (const row of sheet.rows) {
    const inputs = expandPriceBookSheet({ headers: sheet.headers, rows: [row] }, mapping, {
      ...options, sourceRowOffset: offset++,
    });
    for (const input of inputs) {
      const template = templates.get(input.entityType);
      if (!template) templates.set(input.entityType, { ...input, rows: [] });
      else {
        for (const header of input.headers) {
          if (!template.headers.includes(header)) template.headers.push(header);
        }
        Object.assign(template.mapping, input.mapping);
      }
    }
  }
  for (const entityType of ['products', 'services', 'catalog_prices'] as const) {
    const template = templates.get(entityType);
    if (!template) continue;
    yield { ...template, rows: { async *[Symbol.asyncIterator]() {
      let sourceRowOffset = 0;
      for await (const row of sheet.rows) {
        const inputs = expandPriceBookSheet({ headers: sheet.headers, rows: [row] }, mapping, {
          ...options, diagnostics: undefined, sourceRowOffset: sourceRowOffset++,
        });
        for (const input of inputs) {
          if (input.entityType === entityType) yield* input.rows;
        }
      }
    } } };
  }
}

const MONEY_TARGETS = new Set(['price', 'cost', 'wholesale_cost', 'suggested_retail']);

/**
 * Whether a price book with decimal commas says something else than it did when every file was read with a decimal
 * point. Prices such as 12.50 always came out right.
 */
export async function decimalCommaMatters(sheet: StreamingSheet, mapping: Record<string, string>): Promise<boolean> {
  const targets = Object.entries(mapping);
  const amounts = targets.filter(([, target]) => MONEY_TARGETS.has(target) || priceColumnCurrency(target) !== null).map(([header]) => header);
  const dates = targets.filter(([, target]) => target === 'cost_effective_date').map(([header]) => header);
  const readsOtherwise = (cell: string): boolean => {
    const text = withoutCurrencySign(cell);
    const number = readCsvDecimal(text, 'comma');
    return number.ok ? number.canonical !== text : number.reason === 'ambiguous' || text.includes(',');
  };
  for await (const row of sheet.rows) {
    if (amounts.some((header) => readsOtherwise(row[header] ?? '')) || dates.some((header) => readDayFirstDate(row[header] ?? ''))) return true;
  }
  return false;
}

const withoutCurrencySign = (text: string): string => text.trim().replace(/^(?:[$€£¥]|US\$|CA\$|A\$)\s*/i, '');

const EXACT_DECIMAL_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?$/;

/**
 * Parses a decimal money cell for exact `numeric(20, 6)` wholesale/reference
 * storage without float drift. Strips common leading currency glyphs and
 * thousands separators only when unambiguous.
 */
function parseExactNonNegativeDecimal6(
  raw: string,
  decimalMark: CsvDecimalMark = 'point'
): { ok: true; decimal: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  const number = readCsvDecimal(withoutCurrencySign(trimmed), decimalMark);
  if (number.ok === false) return number;
  const match = EXACT_DECIMAL_PATTERN.exec(decimalMark === 'point' ? ungroupThousands(number.canonical) : number.canonical);
  if (!match) return { ok: false, reason: 'invalid' };
  const sign = match[1];
  const rawInt = match[2].replace(/^0+(?=\d)/, '');
  const rawFrac = match[3] ?? '';
  if (rawInt.length > 14) return { ok: false, reason: 'overflow' };
  if (rawFrac.length > 6) return { ok: false, reason: 'precision' };
  const isZero = rawInt === '0' && /^0*$/.test(rawFrac);
  if (sign === '-' && !isZero) return { ok: false, reason: 'negative' };
  return { ok: true, decimal: `${rawInt}.${rawFrac.padEnd(6, '0')}` };
}

/**
 * Extracts marketplace wholesale cost, suggested retail (MSRP reference-only),
 * and MSP sell price rows alongside supplier offer identity/terms from a sheet.
 * Suggested retail values are strictly preserved as reference metadata and are
 * NEVER emitted as MSP sell prices.
 */
export function extractMarketplacePriceBookRows(
  sheet: { headers: string[]; rows: Array<Record<string, string>> },
  mapping: Record<string, string>,
  options: { defaultCurrency?: string; defaultEffectiveDate?: string; decimalMark?: CsvDecimalMark } = {}
): MarketplaceSpreadsheetExtraction {
  const targetHeaders = new Map<string, string[]>();
  for (const [header, target] of Object.entries(mapping)) {
    if (!isPriceBookTarget(target, { includeMarketplace: true })) {
      throw new Error(`Mapping target "${target}" is not a valid marketplace price book column.`);
    }
    if (!sheet.headers.includes(header)) {
      throw new Error(`Mapped source column "${header}" is not present in the file header.`);
    }
    targetHeaders.set(target, [...(targetHeaders.get(target) ?? []), header]);
  }

  const priceTargets = [...targetHeaders.keys()].filter((target) => priceColumnCurrency(target) !== null);
  const rows: MarketplaceSpreadsheetRow[] = [];

  sheet.rows.forEach((row, index) => {
    const sourceRow = fileRowOf(row) ?? index + 1;
    const cell = (target: string): string | null => {
      for (const header of targetHeaders.get(target) ?? []) {
        const value = row[header];
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
      }
      return null;
    };

    /** Written with a decimal point for whoever reads the amount next. One that cannot be read stays as typed. */
    const amountText = (text: string): string => {
      const number = readCsvDecimal(text, options.decimalMark ?? 'point');
      return number.ok ? number.canonical : text;
    };

    const rowCurrencyRaw = cell('currency');
    const rowCurrency = rowCurrencyRaw ? normalizeCurrencyCode(rowCurrencyRaw) ?? null : null;

    // Wholesale / buy cost (supports both explicit `wholesale_cost` and legacy `cost`)
    const wholesaleCostRaw = cell('wholesale_cost') ?? cell('cost');
    const wholesaleCurrencyRaw = cell('wholesale_currency') ?? cell('cost_currency') ?? rowCurrencyRaw;
    let wholesaleCost: string | null = null;
    let wholesaleCostError: string | null = null;
    let wholesaleCurrency: string | null = null;
    let wholesaleCurrencyError: string | null = null;

    if (wholesaleCostRaw !== null) {
      const parsed = parseExactNonNegativeDecimal6(wholesaleCostRaw, options.decimalMark);
      if (parsed.ok) {
        wholesaleCost = parsed.decimal;
      } else {
        wholesaleCostError = 'reason' in parsed ? parsed.reason : 'invalid_amount';
      }
      if (wholesaleCurrencyRaw) {
        const normalized = normalizeCurrencyCode(wholesaleCurrencyRaw);
        if (normalized) wholesaleCurrency = normalized;
        else wholesaleCurrencyError = 'currency_unsupported';
      } else if (options.defaultCurrency) {
        wholesaleCurrency = normalizeCurrencyCode(options.defaultCurrency) ?? null;
        if (!wholesaleCurrency) wholesaleCurrencyError = 'currency_unsupported';
      } else {
        wholesaleCurrencyError = 'currency_unresolved';
      }
    }

    // Suggested retail (MSRP) — reference only, NEVER published as MSP sell price
    const suggestedRetailRaw = cell('suggested_retail');
    const suggestedRetailCurrencyRaw = cell('suggested_retail_currency') ?? rowCurrencyRaw;
    let suggestedRetail: string | null = null;
    let suggestedRetailError: string | null = null;
    let suggestedRetailCurrency: string | null = null;
    if (suggestedRetailRaw !== null) {
      const parsed = parseExactNonNegativeDecimal6(suggestedRetailRaw, options.decimalMark);
      if (parsed.ok) suggestedRetail = parsed.decimal;
      else suggestedRetailError = 'reason' in parsed ? parsed.reason : 'invalid';
      if (suggestedRetailCurrencyRaw) {
        suggestedRetailCurrency = normalizeCurrencyCode(suggestedRetailCurrencyRaw) ?? null;
      } else if (options.defaultCurrency) {
        suggestedRetailCurrency = normalizeCurrencyCode(options.defaultCurrency) ?? null;
      }
    }

    // Effective date
    const rawDate = cell('cost_effective_date');
    let effectiveDate: string | null = options.defaultEffectiveDate ?? null;
    let effectiveDateError: string | null = null;
    if (rawDate !== null) {
      const normalized = normalizeDateOnly(rawDate);
      if (normalized) effectiveDate = normalized;
      else {
        effectiveDate = null;
        effectiveDateError = 'invalid_date';
      }
    }

    // MSP sell prices (strictly from `price` / `price:<CCY>`, NEVER from `suggested_retail`)
    const sellPrices: MarketplaceSpreadsheetSellPriceCell[] = [];
    for (const header of targetHeaders.get('price') ?? []) {
      const text = row[header]?.trim();
      if (!text) continue;
      const currency = rowCurrency ?? (options.defaultCurrency ? normalizeCurrencyCode(options.defaultCurrency) ?? null : null);
      let error: string | null = null;
      if (rowCurrencyRaw && !rowCurrency) error = 'currency_unsupported';
      else if (!currency) error = 'currency_unresolved';
      else {
        const parsed = parseMoneyToMinorUnits(text, currency, options.decimalMark);
        if (!parsed.ok && 'reason' in parsed) error = parsed.reason;
      }
      sellPrices.push({ header, currency, amountText: amountText(text), error });
    }
    for (const target of priceTargets) {
      const currency = priceColumnCurrency(target);
      for (const header of targetHeaders.get(target) ?? []) {
        const text = row[header]?.trim();
        if (!text) continue;
        let error: string | null = null;
        if (currency) {
          const parsed = parseMoneyToMinorUnits(text, currency, options.decimalMark);
          if (!parsed.ok && 'reason' in parsed) error = parsed.reason;
        }
        sellPrices.push({ header, currency, amountText: amountText(text), error });
      }
    }

    rows.push({
      sourceRow,
      dataRow: index + 1,
      itemRef: cell('item_ref'),
      sku: cell('sku'),
      name: cell('name'),
      vendorName: cell('supplier_vendor'),
      offerCode: cell('supplier_offer_code'),
      offerName: cell('supplier_offer_name'),
      billingTerm: cell('billing_term'),
      commitmentTerm: cell('commitment_term'),
      unitOfMeasure: cell('unit_of_measure'),
      effectiveDate,
      effectiveDateError,
      wholesaleCost,
      wholesaleCostRaw,
      wholesaleCostError,
      wholesaleCurrency,
      wholesaleCurrencyError,
      suggestedRetail,
      suggestedRetailRaw,
      suggestedRetailError,
      suggestedRetailCurrency,
      sellPrices,
    });
  });

  return {
    monetaryDestinations: describePriceBookMonetaryDestinations(mapping),
    rows,
  };
}
