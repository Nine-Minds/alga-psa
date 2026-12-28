import type { Knex } from 'knex';
import { expect, it, vi } from 'vitest';
import { getClientContactVisibilityContext } from './visibility.server';

const { table } = vi.hoisted(() => ({ table: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ tenantDb: () => ({ table }) }));

it('T014 rejects an inactive contact before resolving any portal grants', async () => {
  table.mockReturnValue({
    where: () => ({
      first: async () => ({
        contact_name_id: 'contact', client_id: 'client', is_client_admin: true, is_inactive: true,
      }),
    }),
  });
  await expect(getClientContactVisibilityContext({} as Knex.Transaction, 'tenant', 'contact'))
    .rejects.toThrow('Contact not associated with a client');
  expect(table).toHaveBeenCalledExactlyOnceWith('contacts');
});
