import { AMP_PRICE_ERROR_EXTENSION_KEY, AMP_PRICE_TEXT_EXTENSION_KEY } from '@alga-psa/migration-spec';
import type { CsvConversionDiagnostic, EntityRowsInput, StreamingEntityRowsInput } from './engine';
import { isPriceBookTarget, priceColumnCurrency } from './mapping';
import type { StreamingSheet } from './parse';
import { normalizeCurrencyCode, parseMoneyToMinorUnits } from './values';

/**
 * Expands one price book spreadsheet into the AMP entity streams the existing
 * pipeline understands (plan §4.1):
 *  - `products` / `services` create items or match existing ones (no price on them);
 *  - `catalog_prices` carries one record per price cell, applied at the price book date.
 *
 * Streams are built from canonical-named synthetic rows with an identity
 * mapping, so the CSV engine does all value normalization. Every synthetic row
 * carries an explicit source id built from the ORIGINAL 1-based data row number
 * (`row-<n>`; prices `row-<n>-<CCY|DEFAULT>`), so identities and the report's row
 * order do not depend on which rows were skipped.
 */

export interface PriceBookExpandOptions {
  label: string;
  /** Original data-row offset when expanding a bounded slice. */
  sourceRowOffset?: number;
  /** Job currency (or the tenant default); used for a blank currency cell. Explicit, never an assumption marker. */
  defaultCurrency?: string;
  /** Receives warnings carrying original row numbers. */
  diagnostics?: CsvConversionDiagnostic[];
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

function pushRow(stream: Stream, row: Record<string, string | undefined>): void {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value !== undefined && value !== '') {
      clean[key] = value;
      stream.headers.add(key);
    }
  }
  stream.rows.push(clean);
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
    if (!isPriceBookTarget(target)) {
      throw new Error(`${label}: mapping target "${target}" is not a price book column.`);
    }
    if (!sheet.headers.includes(header)) {
      throw new Error(`${label}: mapped source column "${header}" is not present in the file header (${sheet.headers.join(', ')}).`);
    }
    targetHeaders.set(target, [...(targetHeaders.get(target) ?? []), header]);
  }
  const priceColumns = [...targetHeaders.keys()].filter((target) => priceColumnCurrency(target) !== null);

  const warn = (sourceRow: number, code: string, message: string) =>
    diagnostics?.push({ severity: 'warning', code, message: `${label} row ${sourceRow}: ${message}` });

  const products = newStream();
  const services = newStream();
  const prices = newStream();

  sheet.rows.forEach((row, index) => {
    const n = (options.sourceRowOffset ?? 0) + index + 1;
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

    if (itemRecordCreated) {
      if (kind === 'product') {
        pushRow(products, {
          [SOURCE_ID]: sourceId,
          name,
          sku,
          category_name: cell('category'),
          unit_of_measure: cell('unit_of_measure'),
          cost_minor: cell('cost'),
          cost_currency: cell('cost_currency'),
          description: cell('description'),
          is_active: cell('is_active'),
        });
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
        });
      }
    }

    const rowCurrencyText = cell('currency');
    const rowCurrency = rowCurrencyText ? normalizeCurrencyCode(rowCurrencyText) : undefined;

    // (price text, currency | error, suffix) per price cell.
    const cells: Array<{ text: string; currency?: string; error?: string; suffix: string }> = [];
    const genericHeaders = targetHeaders.get('price') ?? [];
    const genericValues = genericHeaders.flatMap((header, index) => {
      const text = row[header];
      return typeof text === 'string' && text.trim().length > 0
        ? [{ text: text.trim(), sourceIndex: index + 1 }]
        : [];
    });
    if (genericValues.length > 1) {
      warn(n, 'CSV_CONFLICTING_PRICE_COLUMNS', `${genericValues.map(({ text }) => text).join(' / ')} are both mapped to Price; both values are preserved and the duplicate price rows will be blocked for resolution.`);
    }
    for (const [index, value] of genericValues.entries()) {
      if (rowCurrencyText && !rowCurrency) {
        cells.push({ text: value.text, error: genericValues.length > 1 ? 'price_columns_conflict' : 'currency_unsupported', suffix: `DEFAULT-${index + 1}` });
      } else {
        const currency = rowCurrency ?? defaultCurrency;
        cells.push(currency
          ? { text: value.text, currency, error: genericValues.length > 1 ? 'price_columns_conflict' : undefined, suffix: genericValues.length === 1 ? rowCurrency ?? 'DEFAULT' : `DEFAULT-${index + 1}` }
          : { text: value.text, error: genericValues.length > 1 ? 'price_columns_conflict' : 'currency_unresolved', suffix: `DEFAULT-${index + 1}` });
      }
    }
    const generic = genericValues[0]?.text;
    for (const target of priceColumns) {
      const currency = priceColumnCurrency(target) as string;
      const headers = targetHeaders.get(target) ?? [];
      const populated = headers.flatMap((header, index) => {
        const text = row[header];
        return typeof text === 'string' && text.trim().length > 0
          ? [{ text: text.trim(), currency, sourceIndex: index + 1 }]
          : [];
      });
      if (populated.length > 1) {
        warn(n, 'CSV_CONFLICTING_PRICE_COLUMNS', `${populated.map(({ text }) => text).join(' / ')} are both mapped to ${currency}; both values are preserved and the duplicate price rows will be blocked for resolution.`);
      }
      cells.push(...populated.map(({ text, sourceIndex }) => ({
        text,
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

    for (const priceCell of cells) {
      let error = priceCell.error;
      let amount: string | undefined;
      if (priceCell.currency) {
        const parsed = parseMoneyToMinorUnits(priceCell.text, priceCell.currency);
        if (parsed.ok) amount = priceCell.text;
        else if (!error && 'reason' in parsed) error = parsed.reason;
      }
      if (error && error !== 'price_missing' && error !== 'price_columns_conflict') {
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
      });
    }
  });

  const priceExtensions = {
    [AMP_PRICE_TEXT_EXTENSION_KEY]: AMP_PRICE_TEXT_EXTENSION_KEY,
    [AMP_PRICE_ERROR_EXTENSION_KEY]: AMP_PRICE_ERROR_EXTENSION_KEY,
  };
  return [
    ...toInput('products', label, products, defaultCurrency),
    ...toInput('services', label, services, defaultCurrency),
    // Prices never assume a currency: it is explicit per cell, so no default is passed.
    ...toInput('catalog_prices', label, prices, undefined, priceExtensions),
  ];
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
