import { expect, it, vi } from 'vitest';
import { parseCSV } from '@alga-psa/core/csvParser';
import { exportTicketsToCSV } from './ticketExportActions';

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('./optimizedTicketActions', () => ({ getTicketsForList: mocks.list }));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: async () => ({ knex: {} }), tenantDb: () => ({}) }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: 'operator' }, { tenant: 'tenant' }, ...args),
}));

it.each(['=', '+', '-', '@', '\t', '\r'])('keeps leading %j inert through the ticket action', async (prefix) => {
  const label = `${prefix}Customer, "Office"`;
  mocks.list.mockResolvedValue({
    tickets: [{ ticket_id: 'ticket', title: label }],
    metadata: { ticketTags: { ticket: [{ tag_text: label }] } },
  });
  const result = await exportTicketsToCSV({} as never, ['title', 'tags']);
  if (!('csv' in result)) throw new Error('Ticket export failed');
  expect(parseCSV(result.csv)).toEqual([['Title', 'Tags'], [`'${label}`, `'${label}`]]);
});
