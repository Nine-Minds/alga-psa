import { hasPermission } from '@alga-psa/authorization/rbac';
import { createTicketReadScope, readableTicketIds } from '@alga-psa/authorization/ticketReadAuthorization';
import { tenantDb } from '@alga-psa/db';
import type { RecordsImportDefinition } from '@alga-psa/shared/lib/recordsImport/definition';
import { TICKET_RECORDS_IMPORT_FIELDS, parseTicketImportOptions } from './fields';
import { createTicketRowImporter } from './ticketRowImporter';

/** Titles of imported tickets, read through what the user may see now. */
const describeVisibleTickets: RecordsImportDefinition['describeRecords'] = async (knex, tenant, user, ids) => {
  if (ids.length === 0 || !await hasPermission({ ...user, tenant }, 'ticket', 'read', knex)) return new Map();
  const readable = await readableTicketIds(knex, await createTicketReadScope(knex, tenant, user), ids);
  const tickets: Array<{ ticket_id: string; title: string; client_name: string | null }> = await tenantDb(knex, tenant)
    .table('tickets as t')
    .leftJoin('clients as c', function () { this.on('c.tenant', 't.tenant').andOn('c.client_id', 't.client_id'); })
    .whereIn('t.ticket_id', [...readable])
    .select('t.ticket_id', 't.title', 'c.client_name');
  return new Map(tickets.map((ticket) => [ticket.ticket_id, { name: ticket.title, detail: ticket.client_name }]));
};

export const ticketRecordsImport: RecordsImportDefinition = {
  recordType: 'tickets',
  resource: 'ticket',
  targetEntityType: 'tickets',
  fields: TICKET_RECORDS_IMPORT_FIELDS,
  parseOptions: parseTicketImportOptions,
  createImporter: async (_knex, _tenant, options) => createTicketRowImporter(parseTicketImportOptions(options)),
  describeRecords: describeVisibleTickets,
};
