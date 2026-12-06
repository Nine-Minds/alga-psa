import type { Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const database = vi.hoisted(() => ({
  clients: [] as Array<Record<string, unknown>>,
  contacts: [] as Array<Record<string, unknown>>,
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (_connection: unknown, tenant: string) => ({
    table: (name: 'clients' | 'contacts') => {
      const conditions: Record<string, unknown> = { tenant };
      const query = {
        select: () => query,
        where: (values: Record<string, unknown>) => {
          Object.assign(conditions, values);
          return query;
        },
        first: async () => database[name].find((row) =>
          Object.entries(conditions).every(([key, value]) => row[key] === value)
        ),
      };
      return query;
    },
  }),
}));

import { findValidClientDefaultContactId } from '../clientDefaultContact';

const trx = {} as Knex.Transaction;

describe('findValidClientDefaultContactId', () => {
  beforeEach(() => {
    database.clients = [{
      tenant: 'tenant-1',
      client_id: 'client-1',
      properties: JSON.stringify({ primary_contact_id: 'contact-1' }),
    }];
    database.contacts = [{
      tenant: 'tenant-1',
      client_id: 'client-1',
      contact_name_id: 'contact-1',
      is_inactive: false,
    }];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves an active default contact from serialized client properties', async () => {
    await expect(findValidClientDefaultContactId(trx, 'tenant-1', 'client-1')).resolves.toBe('contact-1');
  });

  it.each([
    { reason: 'the contact is inactive', tenant: 'tenant-1', client_id: 'client-1', is_inactive: true },
    { reason: 'the contact belongs to another client', tenant: 'tenant-1', client_id: 'client-2', is_inactive: false },
    { reason: 'the contact belongs to another tenant', tenant: 'tenant-2', client_id: 'client-1', is_inactive: false },
  ])('does not use a serialized default when $reason', async ({ tenant, client_id, is_inactive }) => {
    database.contacts = [{ tenant, client_id, contact_name_id: 'contact-1', is_inactive }];

    await expect(findValidClientDefaultContactId(trx, 'tenant-1', 'client-1')).resolves.toBeNull();
  });

  it('reports malformed serialized properties and does not resolve a default', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    database.clients[0].properties = '{invalid';

    await expect(findValidClientDefaultContactId(trx, 'tenant-1', 'client-1')).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith('[clientDefaultContact] Invalid JSON in client properties; ignoring default contact.');
  });
});
