import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Holder columns appended to every asset export row (asset checkout parity, FR-I I6).
 * Values are display names only, never ids. Assets without an open checkout get empty strings.
 */
export interface AssetExportHolderColumns {
  holder_kind: string;
  holder_name: string;
  checkout_due_date: string;
}

export const EMPTY_ASSET_EXPORT_HOLDER: AssetExportHolderColumns = {
  holder_kind: '',
  holder_name: '',
  checkout_due_date: '',
};

const fullName = (first?: string | null, last?: string | null): string =>
  [first, last].map((part) => (part ?? '').trim()).filter(Boolean).join(' ');

/**
 * Loads each asset's open checkout (mirrors `getOpenAssetCheckout`: not checked in, not
 * `requested`) and the holder's display name in ONE tenant-scoped query: the holder tables are
 * left-joined by kind, so the cost does not grow with the row count.
 */
export async function loadAssetExportHolders(
  conn: Knex | Knex.Transaction,
  tenant: string,
  assetIds: readonly string[],
): Promise<Map<string, AssetExportHolderColumns>> {
  const result = new Map<string, AssetExportHolderColumns>();
  if (assetIds.length === 0) return result;

  const db = tenantDb(conn, tenant);
  let query = db.table('checkouts as co');
  const joinKind = (kind: string) => (join: Knex.JoinClause) => {
    join.andOn('co.holder_kind', '=', conn.raw('?', [kind]));
  };
  query = db.tenantJoin(query, 'contacts as hc', 'hc.contact_name_id', 'co.holder_id', {
    type: 'left', rootTenantColumn: 'co.tenant', on: joinKind('contact'),
  });
  query = db.tenantJoin(query, 'users as hu', 'hu.user_id', 'co.holder_id', {
    type: 'left', rootTenantColumn: 'co.tenant', on: joinKind('user'),
  });
  query = db.tenantJoin(query, 'client_locations as hl', 'hl.location_id', 'co.holder_id', {
    type: 'left', rootTenantColumn: 'co.tenant', on: joinKind('location'),
  });
  query = db.tenantJoin(query, 'assets as ha', 'ha.asset_id', 'co.holder_id', {
    type: 'left', rootTenantColumn: 'co.tenant', on: joinKind('asset'),
  });
  query = db.tenantJoin(query, 'clients as hcl', 'hcl.client_id', 'co.holder_id', {
    type: 'left', rootTenantColumn: 'co.tenant', on: joinKind('client'),
  });

  const rows = await query
    .where('co.item_kind', 'asset')
    .whereNull('co.checked_in_at')
    .whereNot('co.state', 'requested')
    .whereRaw('co.item_id = ANY(?::uuid[])', [assetIds as string[]])
    .select(
      'co.item_id',
      'co.holder_kind',
      'co.expected_checkin_at',
      'hc.full_name as contact_name',
      'hu.first_name as user_first_name',
      'hu.last_name as user_last_name',
      'hu.username as user_username',
      'hl.location_name as location_name',
      'ha.name as asset_name',
      'ha.asset_tag as asset_tag',
      'hcl.client_name as client_name',
    ) as Array<Record<string, any>>;

  for (const row of rows) {
    let name = '';
    switch (row.holder_kind) {
      case 'contact': name = (row.contact_name ?? '').trim(); break;
      case 'user': name = fullName(row.user_first_name, row.user_last_name) || (row.user_username ?? '').trim(); break;
      case 'location': name = (row.location_name ?? '').trim(); break;
      case 'asset': name = (row.asset_name ?? '').trim() || (row.asset_tag ?? '').trim(); break;
      case 'client': name = (row.client_name ?? '').trim(); break;
    }
    const due = row.expected_checkin_at
      ? new Date(row.expected_checkin_at).toISOString()
      : '';
    result.set(String(row.item_id), {
      holder_kind: String(row.holder_kind ?? ''),
      holder_name: name,
      checkout_due_date: due,
    });
  }
  return result;
}
