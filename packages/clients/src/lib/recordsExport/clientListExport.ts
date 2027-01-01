import type { Knex } from 'knex';
import { z } from 'zod';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { tenantDb } from '@alga-psa/db';
import {
  RecordsExportRefusedError,
  parseRecordsExportIds,
  recordsExportBatches,
  type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';
import { createTagTextReader } from '@alga-psa/tags/lib/tagTexts';
import type { IClient, IUserWithRoles } from '@alga-psa/types';
import { applyClientListSort, clientListQuery } from '../clientListRead';
import { toClientSinceDate } from '../clientSince';

const COLUMNS = [
  'client_name', 'website', 'client_type', 'is_inactive', 'notes', 'client_since', 'tags',
  'location_name', 'email', 'phone_number', 'address_line1', 'address_line2', 'city', 'state_province', 'postal_code', 'country',
] as const;

const filtersSchema = z.object({
  statusFilter: z.enum(['all', 'active', 'inactive']).optional(),
  searchTerm: z.string().max(1000).optional(),
  clientTypeFilter: z.enum(['all', 'company', 'individual']).optional(),
  lifecycleFilter: z.enum(['all', 'prospect', 'active', 'former']).optional(),
  selectedTags: z.array(z.string()).max(1000).optional(),
});

const paramsSchema = z.object({
  sortBy: z.string().max(100).optional(),
  sortDirection: z.enum(['asc', 'desc']).default('asc'),
}).and(z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('selected'), clientIds: z.unknown().transform(parseRecordsExportIds) }),
  z.object({ mode: z.literal('matching'), filters: filtersSchema }),
]));

async function searchPermissions(trx: Knex.Transaction, user: IUserWithRoles, searchTerm: string | undefined): Promise<string[]> {
  if (!searchTerm?.trim()) return [];
  const permissions = ['client:read'];
  for (const resource of ['document', 'interaction']) {
    if (await hasPermission(user, resource, 'read', trx)) permissions.push(`${resource}:read`);
  }
  return permissions;
}

interface DefaultLocation {
  client_id: string;
  location_name: string | null;
  email: string | null;
  phone: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state_province: string | null;
  postal_code: string | null;
  country_name: string | null;
}

function toRow(client: IClient, location: DefaultLocation | undefined, tags: string | undefined): Record<(typeof COLUMNS)[number], string> {
  return {
    client_name: client.client_name,
    website: client.url || '',
    client_type: client.client_type || 'company',
    is_inactive: client.is_inactive ? 'true' : 'false',
    notes: client.notes || '',
    client_since: toClientSinceDate(client.client_since) || '',
    tags: tags ?? '',
    location_name: location?.location_name || '',
    email: location?.email || '',
    phone_number: location?.phone || '',
    address_line1: location?.address_line1 || '',
    address_line2: location?.address_line2 || '',
    city: location?.city || '',
    state_province: location?.state_province || '',
    postal_code: location?.postal_code || '',
    country: location?.country_name || '',
  };
}

/** The ticked clients, or every client the filters of the list show. */
export const clientListExport: RecordsExportDefinition = {
  source: 'clients',
  origin: 'list',
  resource: 'client',
  formats: ['csv'],
  parseParams(raw) {
    const params = paramsSchema.safeParse(raw);
    if (!params.success) throw new RecordsExportRefusedError('INVALID', 'The client filters are not valid.');
    return params.data;
  },
  fileName: () => 'clients',
  async open({ trx, tenant, user, params }) {
    const request = params as z.infer<typeof paramsSchema>;
    const filters = request.mode === 'matching' ? request.filters : {};
    const { query } = await clientListQuery(trx, tenant, user, filters, await searchPermissions(trx, user, filters.searchTerm));
    if (request.mode === 'selected') query.whereRaw('c.client_id = ANY(?::uuid[])', [request.clientIds]);
    const rows: Array<{ client_id: string }> = await applyClientListSort(query, request.sortBy, request.sortDirection)
      .orderBy('c.client_id').select('c.client_id');
    const ids = [...new Set(rows.map((row) => row.client_id))];

    const db = tenantDb(trx, tenant);
    const readTags = await createTagTextReader(trx, tenant, user, 'client');
    return {
      columns: COLUMNS.map((key) => ({ key, header: key })),
      rows: recordsExportBatches(ids, async (batch) => {
        const clients: IClient[] = await db.table('clients').whereIn('client_id', batch);
        // The newest of several default locations wins, as on the list.
        const locations: DefaultLocation[] = await db.table('client_locations').where({ is_default: true }).whereIn('client_id', batch)
          .orderByRaw('updated_at ASC NULLS FIRST');
        const tags = await readTags(batch);
        const byId = new Map(clients.map((client) => [client.client_id, client]));
        const locationOf = new Map(locations.map((location) => [location.client_id, location]));
        return batch.flatMap((id) => (byId.has(id) ? [toRow(byId.get(id)!, locationOf.get(id), tags.get(id))] : []));
      }),
    };
  },
};
