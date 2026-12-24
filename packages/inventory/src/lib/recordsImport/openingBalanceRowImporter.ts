import { tenantDb } from '@alga-psa/db';
import type { RecordsImportRowImporter } from '@alga-psa/shared/lib/recordsImport/definition';
import { ROW_NOT_PERMITTED, isPermissionDenied } from '@alga-psa/shared/lib/recordsImport/rowAccess';
import { RecordsImportRowError, type RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import { lockStockLevel } from '@alga-psa/shared/lib/inventory/stockMovements';
import { recordStockMovement } from '../movements';
import { totalProductOnHand } from '../receive';
import { openingBalanceReason, type OpeningBalanceImportOptions } from './fields';
import {
  LOCATION_NOT_FOUND, MAC_EXISTS, PRODUCT_NOT_FOUND, SERIAL_EXISTS, alreadyImported, stockMessage,
} from './openingBalanceImportMessages';
import {
  batchReceipts, existingMacs, existingSerials, findStockLocations, findStockProducts, settingsProblem,
  type StockImportContext, type StockSettings,
} from './openingBalanceReferences';
import { shapeOpeningBalanceRow, type OpeningBalanceRow, type OpeningBalanceValues } from './openingBalanceRows';

const refuse = (message: RecordsImportMessage): never => { throw new RecordsImportRowError(message); };

/** What the results list says about an error a row failed with. Null for one that is not about the row. */
export function describeOpeningBalanceRowError(error: unknown): RecordsImportMessage | null {
  if (error instanceof RecordsImportRowError) return error.detail;
  if (isPermissionDenied(error)) return ROW_NOT_PERMITTED;
  const { code } = (error ?? {}) as { code?: string };
  if (code === '23505') return stockMessage('conflict', 'The row conflicts with an existing unit. Import it again.');
  if (code === '23503') return stockMessage('referenceMissing', 'The product or location of this row no longer exists. Import the file again.');
  // The database's own text would quote the SQL.
  if (code?.startsWith('22') || code?.startsWith('23')) return stockMessage('invalidValue', 'One of the values in this row is invalid.');
  return null;
}

/**
 * Writes one opening balance. Stock is never added twice:
 *
 * - The engine saves a row's stock and its outcome in one transaction, so a job that is delivered again skips the row.
 * - A product at a location gets one bulk balance per batch label. The label is in the reason of the movement.
 * - A serial number of a product is imported once, whatever the label.
 *
 * The lock on the product's settings comes first, so two imports of the same product take turns and the second one sees
 * what the first one wrote.
 */
export function createOpeningBalanceRowImporter(
  { batchLabel, createMissingSettings }: OpeningBalanceImportOptions,
  currencyCode: string,
): RecordsImportRowImporter {
  const reason = openingBalanceReason(batchLabel);

  /** The product's settings, locked until the row is saved. */
  async function lockSettings({ trx, tenant }: StockImportContext, serviceId: string, serialized: boolean): Promise<StockSettings> {
    const locked = () => tenantDb(trx, tenant).table('product_inventory_settings').where({ service_id: serviceId }).forUpdate()
      .first('service_id', 'track_stock', 'is_serialized', 'average_cost', 'cost_currency') as unknown as Promise<StockSettings | undefined>;
    let settings = await locked();
    if (!settings && createMissingSettings) {
      await tenantDb(trx, tenant).table('product_inventory_settings')
        .insert({ tenant, service_id: serviceId, track_stock: true, is_serialized: serialized, cost_currency: currencyCode })
        .onConflict(['tenant', 'service_id']).ignore();
      settings = await locked();
    }
    const problem = settingsProblem(settings, serialized, false);
    if (problem) refuse(problem);
    return settings!;
  }

  /** Returns the movement, or why the row is skipped. */
  async function addUnit(context: StockImportContext, row: OpeningBalanceRow, settings: StockSettings, locationId: string): Promise<string | RecordsImportMessage> {
    const { trx, tenant, user } = context;
    const serial = row.serial_number!;
    if ((await existingSerials(context, [settings.service_id], [serial])).size > 0) return SERIAL_EXISTS;
    if (row.mac_address && (await existingMacs(context, [row.mac_address])).size > 0) refuse(MAC_EXISTS);
    const cost = { unit_cost: row.unit_cost_cents, cost_currency: settings.cost_currency ?? currencyCode };
    const [unit] = await tenantDb(trx, tenant).table('stock_units').insert({
      tenant, service_id: settings.service_id, serial_number: serial, mac_address: row.mac_address, status: 'in_stock',
      location_id: locationId, ...cost, received_at: trx.fn.now(),
    }).returning('unit_id');
    const movement = await recordStockMovement(trx, tenant, {
      movement_type: 'receipt', service_id: settings.service_id, quantity: 1, unit_id: unit.unit_id, to_location_id: locationId,
      ...cost, reason, performed_by: user.user_id,
    });
    return movement.movement_id;
  }

  /** Returns the movement, or why the row is skipped. */
  async function addQuantity(context: StockImportContext, row: OpeningBalanceRow, settings: StockSettings, locationId: string): Promise<string | RecordsImportMessage> {
    const { trx, tenant, user } = context;
    const serviceId = settings.service_id;
    await lockStockLevel(trx, tenant, serviceId, locationId);
    const batch = await batchReceipts(context, [serviceId], batchLabel);
    const here = batch.filter((receipt) => receipt.to_location_id === locationId);
    if (here.length > 0) return alreadyImported(here.reduce((sum, receipt) => sum + Number(receipt.quantity), 0), row.quantity);

    // Quantities this batch added without a cost say nothing about it, wherever they stand in the file.
    const uncosted = batch.reduce((sum, receipt) => sum + (receipt.unit_cost === null ? Number(receipt.quantity) : 0), 0);
    const costed = row.unit_cost_cents === null ? 0 : Math.max(0, await totalProductOnHand(trx, tenant, serviceId) - uncosted);
    const movement = await recordStockMovement(trx, tenant, {
      movement_type: 'receipt', service_id: serviceId, quantity: row.quantity, to_location_id: locationId,
      unit_cost: row.unit_cost_cents, cost_currency: settings.cost_currency ?? currencyCode, reason, performed_by: user.user_id,
    });
    if (row.unit_cost_cents !== null) {
      // The same moving average as a receipt by hand.
      const value = costed * Number(settings.average_cost ?? 0) + row.quantity * row.unit_cost_cents;
      await tenantDb(trx, tenant).table('product_inventory_settings').where({ service_id: serviceId })
        .update({ average_cost: Math.round(value / (costed + row.quantity)), updated_at: trx.fn.now() });
    }
    return movement.movement_id;
  }

  return {
    async importRow(context, values) {
      const { row, errors } = shapeOpeningBalanceRow(values as OpeningBalanceValues, currencyCode);
      if (!row) return refuse(errors[0]);
      // For every row: access removed during a long import stops the rows that follow.
      const location = (await findStockLocations(context, [row.location]))(row.location) ?? refuse(LOCATION_NOT_FOUND);
      const product = (await findStockProducts(context, [row]))(row) ?? refuse(PRODUCT_NOT_FOUND);

      const serialized = row.serial_number !== null;
      const settings = await lockSettings(context, product.service_id, serialized);
      const added = await (serialized ? addUnit : addQuantity)(context, row, settings, location.location_id);
      if (typeof added !== 'string') return { outcome: 'skipped', message: added };
      return { outcome: 'created', message: stockMessage('created', 'Stock added'), recordId: added };
    },
    describeError: describeOpeningBalanceRowError,
  };
}
