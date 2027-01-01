import { z } from 'zod';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { subjectFromServiceContext } from '@alga-psa/authorization/rest/serviceContextSubject';
import { tenantDb } from '@alga-psa/db';
import {
  RecordsExportRefusedError,
  recordsExportBatches,
  type RecordsExportDefinition,
} from '@alga-psa/shared/lib/recordsExport/definition';
import { getContactLocationsForContacts } from '@alga-psa/shared/models/contactLocation';
import { applyDefaultPhoneJoins } from '../contactDefaultPhone';

const paramsSchema = z.object({ client_id: z.guid().optional() });

const COLUMNS = {
  contact_name_id: 'ID', full_name: 'Full Name', email: 'Email', default_phone_number: 'Phone', default_phone_type: 'Phone Type',
  role: 'Role', client_name: 'Client', is_inactive: 'Inactive', work_arrangement: 'Work Arrangement', locations: 'Locations',
  primary_location: 'Primary Location', created_at: 'Created At',
};

function csvContact(contact: Record<string, any>): Record<string, unknown> {
  return {
    ...contact,
    is_inactive: contact.is_inactive ? 'Yes' : 'No',
    // "Warehouse; Head office": the separator the contact import reads back.
    locations: contact.locations.map((location: any) => location.location_name).filter(Boolean).join('; '),
    primary_location: contact.locations.find((location: any) => location.is_primary)?.location_name ?? '',
    created_at: contact.created_at ? String(contact.created_at) : '',
  };
}

/** `GET /api/v1/contacts/export`: the active contacts the caller may read. */
export const contactApiExport: RecordsExportDefinition = {
  source: 'api.contacts',
  origin: 'api',
  resource: 'contact',
  formats: ['csv', 'json'],
  parseParams(raw) {
    const params = paramsSchema.safeParse(raw);
    if (!params.success) throw new RecordsExportRefusedError('INVALID', 'The contact filters are not valid.');
    return params.data;
  },
  fileName: () => 'contacts',
  async open({ trx, tenant, user, apiKeyId, params, format }) {
    const db = tenantDb(trx, tenant);
    const subject = subjectFromServiceContext({ tenant, userId: user.user_id, user, apiKeyId });
    const readable = db.table('contacts as c').where('c.is_inactive', false).orderBy('c.full_name').orderBy('c.contact_name_id');
    if (params.client_id) readable.where('c.client_id', params.client_id as string);
    (await (await createClientScopeContext(trx, tenant, subject)).narrowing('contact', 'c')).apply(readable);
    const ids: string[] = await readable.pluck('c.contact_name_id');

    const rows = recordsExportBatches(ids, async (batch) => {
      const query = db.table('contacts as c');
      db.tenantJoin(query, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });
      const contacts: Array<Record<string, any>> = await applyDefaultPhoneJoins(query, trx, tenant)
        .whereIn('c.contact_name_id', batch)
        .select(
          'c.contact_name_id', 'c.full_name', 'c.email', 'c.role', 'c.is_inactive', 'c.work_arrangement', 'c.created_at',
          'comp.client_name', 'cpn_default.phone_number as default_phone_number',
          trx.raw('COALESCE(cptd_default.label, cpn_default.canonical_type) as default_phone_type'),
        )
        .orderBy('c.full_name').orderBy('c.contact_name_id');
      const locations = await getContactLocationsForContacts(trx, tenant, batch);
      const complete = contacts.map((contact) => ({ ...contact, locations: locations.get(contact.contact_name_id) ?? [] }));
      return format === 'csv' ? complete.map(csvContact) : complete;
    });
    return {
      columns: Object.entries(COLUMNS).map(([key, header]) => ({ key, header })), rows,
      ...(format === 'json' ? { envelope: { head: '{"data":[', tail: ']}' } } : {}),
    };
  },
};
