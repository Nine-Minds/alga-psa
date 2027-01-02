/**
 * A ticket only ever names a contact of its own client. An unattended write keeps the ticket,
 * leaves the other client's contact off and writes that on the ticket; a waiting caller is refused.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const dbRef = vi.hoisted(() => ({ knex: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  withAdminTransaction: async (callback: (trx: any) => Promise<unknown>) => dbRef.knex.transaction(callback),
}));

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/event-bus/publishers')>()),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { TicketContactClientMismatchError } from '@alga-psa/shared/models/ticketContactOwnership';
import { silentTicketCreation } from '../../../../shared/lib/tickets/ticketLifecycleEvents';
import { createTicketFromEmail } from '../../../../shared/workflow/actions/emailWorkflowActions';

let db: Knex;
let f: Awaited<ReturnType<typeof createFixture>>;

async function createFixture() {
  const tenant = await createTenant(db, `Requester ${uuidv4().slice(0, 6)}`);
  const clientId = await createClient(db, tenant, 'Acme Corp');
  const otherClientId = await createClient(db, tenant, 'Other Co');
  const userId = await createUser(db, tenant);
  const scoped = tenantDb(db, tenant);
  const boardId = uuidv4();
  await scoped.table('boards').insert({ tenant, board_id: boardId, board_name: 'Support', is_default: true });
  const statusId = uuidv4();
  await scoped.table('statuses').insert({
    tenant, status_id: statusId, board_id: boardId, name: 'New', status_type: 'ticket',
    item_type: 'ticket', order_number: 1, is_default: true, is_closed: false,
  });
  const priorityId = uuidv4();
  await scoped.table('priorities').insert({
    tenant, priority_id: priorityId, priority_name: 'Medium', item_type: 'ticket',
    order_number: 1, color: '#ccc', created_by: userId,
  });
  const contact = async (owner: string | null, name: string) => {
    const id = uuidv4();
    await scoped.table('contacts').insert({
      tenant, contact_name_id: id, client_id: owner, full_name: name, email: `${id}@example.com`,
    });
    return id;
  };
  return {
    tenant, clientId, userId, boardId, statusId, priorityId,
    contactId: await contact(clientId, 'Own Person'),
    foreignContactId: await contact(otherClientId, 'Foreign Person'),
  };
}

const stored = (ticketId: string) => tenantDb(db, f.tenant).table('tickets').where({ ticket_id: ticketId }).first();
const traces = (ticketId: string) => tenantDb(db, f.tenant).table('ticket_audit_logs')
  .where({ ticket_id: ticketId, event_type: 'TICKET_REQUESTER_DROPPED' });

const input = (extra: Record<string, unknown>) => ({
  title: 'Printer down', client_id: f.clientId, board_id: f.boardId, status_id: f.statusId,
  priority_id: f.priorityId, ...extra,
});

const create = (extra: Record<string, unknown>, policy: 'fallback' | 'refuse') => db.transaction((trx) =>
  TicketModel.createTicket(input(extra) as any, f.tenant, trx, { boardFieldPolicy: policy },
    silentTicketCreation('test'), undefined, f.userId));

describe('a requester from another client (integration)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    dbRef.knex = db;
    f = await createFixture();
  }, 900_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('keeps an inbound email ticket, without the other client\'s contact, and says so', async () => {
    const result = await createTicketFromEmail(
      { ...input({ contact_id: f.foreignContactId }), description: 'From the mailbox', source: 'email' } as any,
      f.tenant,
    );
    expect(await stored(result.ticket_id)).toMatchObject({ client_id: f.clientId, contact_name_id: null });
    const [trace] = await traces(result.ticket_id);
    expect(trace).toMatchObject({ actor_type: 'system' });
    expect(trace.details).toMatchObject({ contact_id: f.foreignContactId, contact_name: 'Foreign Person' });
  });

  it('refuses a waiting caller and writes nothing', async () => {
    const before = await tenantDb(db, f.tenant).table('tickets').count('* as n').first();
    await expect(create({ contact_id: f.foreignContactId }, 'refuse')).rejects.toThrow(TicketContactClientMismatchError);
    expect(await tenantDb(db, f.tenant).table('tickets').count('* as n').first()).toEqual(before);
  });

  it('applies the rest of an unattended update and keeps the current requester', async () => {
    const { ticket_id } = await create({ contact_id: f.contactId }, 'refuse');
    await db.transaction((trx) => TicketModel.updateTicket(
      ticket_id, { title: 'Renamed by webhook', contact_name_id: f.foreignContactId }, f.tenant, trx, TEST_ACTIVITY,
      { boardFieldPolicy: 'fallback' },
    ));
    expect(await stored(ticket_id)).toMatchObject({ title: 'Renamed by webhook', contact_name_id: f.contactId });
    expect(await traces(ticket_id)).toHaveLength(1);
  });

  it('refuses the MSP update path at the destination gate instead of failing at commit', async () => {
    const { ticket_id } = await create({ contact_id: f.contactId }, 'refuse');
    const { updateTicketInTransaction } = await import('@alga-psa/tickets/actions/optimizedTicketActions');
    const user = { user_id: f.userId, tenant: f.tenant, user_type: 'internal', roles: [] } as any;
    await expect(db.transaction((trx) => updateTicketInTransaction(
      trx, user, f.tenant, ticket_id, { contact_name_id: f.foreignContactId },
    ))).rejects.toThrow('Invalid contact: Contact does not belong to the selected client');
    expect(await stored(ticket_id)).toMatchObject({ contact_name_id: f.contactId });
  });
});

const TEST_ACTIVITY = { actor: { actorType: 'system' as const }, source: 'system' as const };
