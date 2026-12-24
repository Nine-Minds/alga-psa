import type { RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import { parseOpeningBalanceImportOptions, type OpeningBalanceImportOptions } from './recordsImport/fields';
import {
  ALREADY_IMPORTED, LOCATION_NOT_FOUND, MAC_EXISTS, PRODUCT_NOT_FOUND, SERIAL_EXISTS, stockMessage,
} from './recordsImport/openingBalanceImportMessages';
import {
  batchReceipts, existingMacs, existingSerials, findStockLocations, findStockProducts, lookupKey, pairKey, settingsProblem,
  stockOnHand, stockSettings, type StockImportContext, type StockLocation, type StockProduct,
} from './recordsImport/openingBalanceReferences';
import { readOpeningBalanceRows, shapeOpeningBalanceRow, type OpeningBalanceRow } from './recordsImport/openingBalanceRows';
import { resolveTenantCurrency } from './tenantCurrency';

export type OpeningBalanceOptions = Partial<OpeningBalanceImportOptions>;

export interface OpeningBalanceNote {
  row: number;
  message: RecordsImportMessage;
}

/** The first notes of a kind, and how many there are. */
export interface OpeningBalanceNotes {
  count: number;
  first: OpeningBalanceNote[];
}

export interface OpeningBalancePreviewRow {
  row: number;
  service_id: string;
  service_name: string | null;
  sku: string | null;
  location_name: string;
  quantity: number;
  serial_number: string | null;
  unit_cost_cents: number | null;
}

/** What an import of the file would do now. Lists are cut short: a file can hold 100,000 rows. */
export interface OpeningBalancePreview {
  /** What is wrong with the file as a whole. Nothing can be imported then. */
  file_errors: RecordsImportMessage[];
  data_rows: number;
  /** Every row that cannot be imported. */
  error_rows: number[];
  errors: OpeningBalanceNotes;
  /** Rows whose stock is already in. The import skips them. */
  skipped: OpeningBalanceNotes;
  warnings: OpeningBalanceNotes;
  /** The first rows that would add stock. */
  rows: OpeningBalancePreviewRow[];
  /** Counts only rows that would add stock. */
  summary: {
    rows: number;
    products: number;
    locations: number;
    serialized_units: number;
    bulk_quantity: number;
    total_value_cents: number;
    settings_to_create: number;
  };
}

const LISTED_NOTES = 20;
const SAMPLE_ROWS = 8;

const firstOf = (notes: OpeningBalanceNote[]): OpeningBalanceNotes => ({
  count: notes.length, first: [...notes].sort((a, b) => a.row - b.row).slice(0, LISTED_NOTES),
});

interface Candidate {
  rowNumber: number;
  row: OpeningBalanceRow;
  product: StockProduct;
  location: StockLocation;
}

/** Checks a file with the lookups the import itself uses, for the same user. Writes nothing. */
export async function validateOpeningBalance(
  context: StockImportContext,
  csvText: string,
  opts?: OpeningBalanceOptions,
): Promise<OpeningBalancePreview> {
  const { batchLabel, createMissingSettings } = parseOpeningBalanceImportOptions(opts);
  const file = readOpeningBalanceRows(csvText);
  const currency = await resolveTenantCurrency(context.trx, context.tenant);
  const [errors, skipped, warnings]: [OpeningBalanceNote[], OpeningBalanceNote[], OpeningBalanceNote[]] = [[], [], []];

  const shaped: Array<{ rowNumber: number; row: OpeningBalanceRow }> = [];
  for (const { rowNumber, values } of file.rows) {
    const { row, errors: problems } = shapeOpeningBalanceRow(values, currency);
    if (row) shaped.push({ rowNumber, row });
    else for (const message of problems) errors.push({ row: rowNumber, message });
  }

  const productOf = await findStockProducts(context, shaped.map(({ row }) => row));
  const locationOf = await findStockLocations(context, shaped.map(({ row }) => row.location));
  let candidates: Candidate[] = [];
  for (const { rowNumber, row } of shaped) {
    const [product, location] = [productOf(row), locationOf(row.location)];
    if (product && location) candidates.push({ rowNumber, row, product, location });
    if (!product) errors.push({ row: rowNumber, message: PRODUCT_NOT_FOUND });
    if (!location) errors.push({ row: rowNumber, message: LOCATION_NOT_FOUND });
  }
  /** Keeps the candidates without a problem, and lists the others. */
  const refuse = (problemOf: (candidate: Candidate) => RecordsImportMessage | null) => {
    candidates = candidates.filter((candidate) => {
      const message = problemOf(candidate);
      if (message) errors.push({ row: candidate.rowNumber, message });
      return !message;
    });
  };

  const settings = new Map((await stockSettings(context, candidates.map(({ product }) => product.service_id)))
    .map((row) => [row.service_id, row]));
  refuse(({ row, product }) => settingsProblem(settings.get(product.service_id), row.serial_number !== null, createMissingSettings));
  // The first row of a product decides how it will be tracked. A file that says both does not tell which is meant.
  const kinds = new Map<string, Set<boolean>>();
  for (const { row, product } of candidates) {
    if (settings.has(product.service_id)) continue;
    kinds.set(product.service_id, (kinds.get(product.service_id) ?? new Set()).add(row.serial_number !== null));
  }
  refuse(({ product }) => ((kinds.get(product.service_id)?.size ?? 0) > 1
    ? stockMessage('mixedKinds', 'Some rows of this product have a serial number and some do not. Use one kind for the whole product')
    : null));

  const serialRows = candidates.filter(({ row }) => row.serial_number !== null);
  const bulkRows = candidates.filter(({ row }) => row.serial_number === null);
  const serials = await existingSerials(
    context, serialRows.map(({ product }) => product.service_id), serialRows.map(({ row }) => row.serial_number!),
  );
  const batch = new Set((await batchReceipts(context, bulkRows.map(({ product }) => product.service_id), batchLabel))
    .map((receipt) => pairKey(receipt.service_id, receipt.to_location_id)));
  const macs = await existingMacs(context, serialRows.flatMap(({ row }) => row.mac_address ?? []));

  const targetOf = ({ row, product, location }: Candidate) =>
    pairKey(product.service_id, row.serial_number === null ? location.location_id : lookupKey(row.serial_number));
  candidates = candidates.filter((candidate) => {
    const serialized = candidate.row.serial_number !== null;
    if (!(serialized ? serials : batch).has(targetOf(candidate))) return true;
    skipped.push({ row: candidate.rowNumber, message: serialized ? SERIAL_EXISTS : ALREADY_IMPORTED });
    return false;
  });

  const [targets, fileMacs] = [new Map<string, number>(), new Map<string, number>()];
  refuse((candidate) => {
    const { row, rowNumber } = candidate;
    const mac = lookupKey(row.mac_address);
    if (macs.has(mac)) return MAC_EXISTS;
    const earlier = targets.get(targetOf(candidate));
    if (earlier !== undefined) {
      return row.serial_number === null
        ? stockMessage('duplicatePair', `Same product and location as row ${earlier}. Only row ${earlier} can be imported: put the total on one line`, { row: earlier })
        : stockMessage('duplicateSerial', `Same product and serial number as row ${earlier}`, { row: earlier });
    }
    const earlierMac = fileMacs.get(mac);
    if (mac && earlierMac !== undefined) return stockMessage('duplicateMac', `Same MAC address as row ${earlierMac}`, { row: earlierMac });
    targets.set(targetOf(candidate), rowNumber);
    if (mac) fileMacs.set(mac, rowNumber);
    return null;
  });

  const onHand = await stockOnHand(context, candidates.filter(({ row }) => row.serial_number === null).map(({ product }) => product.service_id));
  for (const { rowNumber, row, product, location } of candidates) {
    const quantity = row.serial_number === null ? onHand.get(pairKey(product.service_id, location.location_id)) ?? 0 : 0;
    if (quantity > 0) {
      warnings.push({
        row: rowNumber,
        message: stockMessage('willAdd', `The location already has ${quantity} on hand. The import will add to it`, { quantity }),
      });
    }
  }

  const added = candidates.map(({ row }) => row);
  const products = new Set(candidates.map(({ product }) => product.service_id));
  return {
    file_errors: file.errors,
    data_rows: file.rows.length,
    error_rows: [...new Set(errors.map(({ row }) => row))].sort((a, b) => a - b),
    errors: firstOf(errors),
    skipped: firstOf(skipped),
    warnings: firstOf(warnings),
    rows: candidates.slice(0, SAMPLE_ROWS).map(({ rowNumber, row, product, location }) => ({
      row: rowNumber,
      service_id: product.service_id,
      service_name: product.service_name,
      sku: product.sku,
      location_name: location.name,
      quantity: row.quantity,
      serial_number: row.serial_number,
      unit_cost_cents: row.unit_cost_cents,
    })),
    summary: {
      rows: candidates.length,
      products: products.size,
      locations: new Set(candidates.map(({ location }) => location.location_id)).size,
      serialized_units: added.filter((row) => row.serial_number !== null).length,
      bulk_quantity: added.reduce((sum, row) => sum + (row.serial_number === null ? row.quantity : 0), 0),
      total_value_cents: added.reduce((sum, row) => sum + row.quantity * (row.unit_cost_cents ?? 0), 0),
      settings_to_create: [...products].filter((serviceId) => !settings.has(serviceId)).length,
    },
  };
}
