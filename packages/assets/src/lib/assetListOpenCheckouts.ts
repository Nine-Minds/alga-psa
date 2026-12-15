import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { AssetListOpenCheckout, CheckoutAcceptanceState } from '@alga-psa/types';
import { isCheckoutOverdue } from '@alga-psa/shared/models/checkoutOverdue';
import { resolveCheckoutTimezone } from '@alga-psa/shared/models/checkoutTimezone';

const toIsoOrNull = (value: unknown): string | null => {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/**
 * S36 / F022: one batched read of the open checkout for each asset on a list page. `is_overdue` uses the shared
 * `isCheckoutOverdue` rule in the tenant timezone, so the Due column agrees with the `checkout_overdue` filter
 * (`openCheckoutOverdueSql`) and the `asset.checkin_due` trigger. Assets without an open checkout are absent.
 */
export async function resolveAssetListOpenCheckouts(
  trx: Knex | Knex.Transaction,
  tenant: string,
  assetIds: readonly string[],
  now: Date = new Date(),
): Promise<Map<string, AssetListOpenCheckout>> {
  const result = new Map<string, AssetListOpenCheckout>();
  if (assetIds.length === 0) return result;

  const rows = await tenantDb(trx, tenant)
    .table('checkouts')
    .where({ item_kind: 'asset', state: 'open' })
    .whereNull('checked_in_at')
    .whereIn('item_id', [...assetIds])
    .select('checkout_id', 'item_id', 'expected_checkin_at', 'acceptance_state') as Array<{
      checkout_id: string;
      item_id: string;
      expected_checkin_at: string | Date | null;
      acceptance_state: CheckoutAcceptanceState | null;
    }>;
  if (rows.length === 0) return result;

  const timezone = await resolveCheckoutTimezone(trx, tenant);
  for (const row of rows) {
    result.set(row.item_id, {
      checkout_id: row.checkout_id,
      expected_checkin_at: toIsoOrNull(row.expected_checkin_at),
      is_overdue: isCheckoutOverdue(
        { state: 'open', checked_in_at: null, expected_checkin_at: row.expected_checkin_at },
        now,
        timezone,
      ),
      acceptance_state: row.acceptance_state ?? 'not_required',
    });
  }
  return result;
}
