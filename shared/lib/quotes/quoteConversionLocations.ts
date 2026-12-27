import { tenantDb } from '@alga-psa/db';
import type { IQuoteItem } from '@alga-psa/types';
import type { Knex } from 'knex';

export async function resolveQuoteConversionLocationNames(
  conn: Knex | Knex.Transaction | undefined,
  tenant: string | undefined,
  clientId: string | null | undefined,
  items: Pick<IQuoteItem, 'location_id'>[],
): Promise<Map<string, string>> {
  if (!conn || !tenant || !clientId) return new Map();

  const locationIds = [...new Set(items.map((item) => item.location_id).filter((id): id is string => Boolean(id)))];
  if (locationIds.length === 0) return new Map();

  const locations = await tenantDb(conn, tenant).table<{
    client_id: string;
    location_id: string;
    location_name: string | null;
    address_line1: string | null;
  }>('client_locations')
    .where({ client_id: clientId })
    .whereIn('location_id', locationIds)
    .select('location_id', 'location_name', 'address_line1');

  return new Map(locations.map(({ location_id, location_name, address_line1 }) => [
    location_id, location_name ?? address_line1 ?? location_id,
  ]));
}
