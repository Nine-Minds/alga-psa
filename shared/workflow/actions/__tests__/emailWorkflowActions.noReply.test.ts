import type { Knex } from 'knex';
import { expect, it, vi } from 'vitest';
import { createTicketFromEmail } from '../emailWorkflowActions';

vi.mock('@alga-psa/db', () => ({
  withAdminTransaction: (run: (trx: unknown) => Promise<unknown>, trx: unknown) => run(trx),
  tenantDb: (trx: Knex.Transaction, tenant: string) => ({
    table: (table: string) => trx(table).where({ tenant }),
  }),
}));
vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: {
    createTicketWithRetry: async () => ({ ticket_id: 'ticket-1', ticket_number: 'T-1' }),
  },
}));
vi.mock('../../../lib/ticketActivity/index', () => ({
  writeTicketActivity: vi.fn(),
  TICKET_ACTIVITY_EVENT: {},
  TICKET_ACTIVITY_ENTITY: {},
  TICKET_ACTIVITY_ACTOR: {},
  TICKET_ACTIVITY_SOURCE: {},
}));
vi.mock('../../adapters/workflowEventPublisher', () => ({ WorkflowEventPublisher: class {} }));
vi.mock('../../adapters/workflowAnalyticsTracker', () => ({ WorkflowAnalyticsTracker: class {} }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));

it('inserts the block in the ticket transaction without overwriting a previous unblock', async () => {
  const recipients = {
    where: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    onConflict: vi.fn().mockReturnThis(),
    ignore: vi.fn().mockResolvedValue(0),
  };
  const tickets = {
    where: vi.fn().mockReturnThis(),
    first: vi.fn().mockResolvedValue({ assigned_to: null, priority_id: null }),
  };
  const trx = vi.fn((table: string) => {
    if (table === 'tickets') return tickets;
    if (table === 'email_blocked_recipients') return recipients;
    throw new Error(`Unexpected table ${table}`);
  });
  const address = 'no-reply@accounts.google.com';
  const ticket = await createTicketFromEmail(
    { title: 'Account alert', description: 'Alert', autoBlockSender: address },
    'tenant-1',
    undefined,
    { existingConnection: trx as unknown as Knex.Transaction },
  );

  expect(ticket.ticket_id).toBe('ticket-1');
  expect(recipients.where).toHaveBeenCalledWith({ tenant: 'tenant-1' });
  expect(recipients.insert).toHaveBeenCalledWith({ tenant: 'tenant-1', email_address: address });
  expect(recipients.onConflict).toHaveBeenCalledWith(['tenant', 'email_address']);
  expect(recipients.ignore).toHaveBeenCalledOnce();
});
