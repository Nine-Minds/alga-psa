/**
 * Which lines of a quote were already added to a ticket or project as materials. A material bills
 * through its ticket or project, so every quote conversion (the billing service and the workflow
 * runtime) leaves these lines out; otherwise the same hardware would be billed twice.
 *
 * Read per table, never joined to `quotes`: the tables can sit in different Citus groups.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  allocatedOneTimeAmountFor,
  getSelectedOneTimeItems,
  resolveQuoteDiscountConversionShares,
  type ConversionQuoteItem,
} from './quoteConversionDiscounts';

export const MATERIAL_CLAIM_REASON = 'Already added to a ticket or project as a material';

export async function quoteItemIdsAddedAsMaterials(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteItemIds: string[],
): Promise<Set<string>> {
  const claimed = new Set<string>();
  if (quoteItemIds.length === 0) return claimed;
  for (const table of ['ticket_materials', 'project_materials']) {
    const rows = await tenantDb(knexOrTrx, tenant).table(table)
      .whereIn('quote_item_id', quoteItemIds)
      .select('quote_item_id') as Array<{ quote_item_id: string }>;
    for (const row of rows) claimed.add(row.quote_item_id);
  }
  return claimed;
}

/**
 * `getSelectedOneTimeItems` without the lines added as materials, and without a discount whose
 * one-time share landed only on those lines (the materials already carry it in their price).
 */
export function selectedOneTimeItemsNotMaterials<T extends ConversionQuoteItem>(
  items: T[],
  materialItemIds: Set<string>,
): T[] {
  const oneTimeItems = getSelectedOneTimeItems(items);
  if (materialItemIds.size === 0) return oneTimeItems;
  const baseIds = new Set(oneTimeItems
    .filter((item) => !item.is_discount && !materialItemIds.has(item.quote_item_id))
    .map((item) => item.quote_item_id));
  const shares = resolveQuoteDiscountConversionShares(items);
  return oneTimeItems.filter((item) => (item.is_discount
    ? allocatedOneTimeAmountFor(shares, item.quote_item_id, baseIds) > 0
    : baseIds.has(item.quote_item_id)));
}
