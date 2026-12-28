import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/authorization/recordMutationAuthorization', async (original) => ({
  ...(await original<typeof import('@alga-psa/authorization/recordMutationAuthorization')>()),
  authorizeRecordMutation: async () => existingClient,
}));

// Client-scope narrowing and the create gate are covered by the S18 integration test; this suite has no subject to resolve.
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({ createClientScopeContext: async () => ({ narrowing: async () => ({ narrowed: false, apply: (query: unknown) => query }), permits: async () => true }) }));

const existingClient = {
  client_id: '11111111-1111-4111-8111-111111111111',
  client_name: 'Acme',
  payment_terms: '30 days',
  url: 'https://acme.example',
  tax_id_number: null,
  is_inactive: false,
  properties: { industry: 'IT', website: 'https://acme.example', defaultLocale: 'en' },
};

const updates: Array<Record<string, unknown>> = [];

function fakeClientsQuery() {
  const query: any = {
    where: () => query,
    first: () => Promise.resolve(existingClient),
    update: (data: Record<string, unknown>) => {
      updates.push(data);
      return { returning: () => Promise.resolve([{ ...existingClient, ...data }]) };
    },
  };
  return query;
}

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return {
    ...actual,
    withTransaction: (_knex: unknown, callback: (trx: unknown) => Promise<unknown>) => callback({}),
    tenantDb: () => ({ table: () => fakeClientsQuery() }),
  };
});

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

async function updateClient(data: Record<string, unknown>) {
  const { ClientService } = await import('../../../lib/api/services/ClientService');
  const service = new ClientService();
  vi.spyOn(service as any, 'clientBillingWritable').mockResolvedValue(true);
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: { raw: (sql: string) => sql } });
  return service.update(existingClient.client_id, data as any, { tenant: 'tenant-1' } as any);
}

describe('ClientService.update properties', () => {
  beforeEach(() => {
    updates.length = 0;
  });

  it('accepts unchanged legacy terms but rejects a different description before writing', async () => {
    const { updateClientSchema } = await import('../../../lib/api/schemas/client');
    await updateClient(updateClientSchema.parse({ payment_terms: '30 days', notes: 'New note' }));
    expect(updates[0]).toMatchObject({ payment_terms: '30 days', notes: 'New note' });
    await expect(updateClient(updateClientSchema.parse({ payment_terms: '15 days' }))).rejects.toThrow('payment terms');
    expect(updates).toHaveLength(1);
  });

  it('merges provided properties into the existing JSONB properties', async () => {
    const result = await updateClient({ properties: { defaultLocale: 'fr' } });

    expect(updates).toHaveLength(1);
    expect(updates[0].properties).toEqual({
      industry: 'IT',
      website: 'https://acme.example',
      defaultLocale: 'fr',
    });
    expect(result.properties).toEqual({ industry: 'IT', website: 'https://acme.example', defaultLocale: 'fr' });
  });

  it('merges properties even when a legacy properties.tax_id is moved to tax_id_number', async () => {
    await updateClient({ properties: { defaultLocale: 'fr', tax_id: ' 12-345 ' } });

    expect(updates[0].tax_id_number).toBe('12-345');
    expect(updates[0].properties).toEqual({
      industry: 'IT',
      website: 'https://acme.example',
      defaultLocale: 'fr',
    });
  });

  it('leaves stored properties untouched when properties are omitted', async () => {
    await updateClient({ client_name: 'Acme Renamed' });

    expect(updates[0]).not.toHaveProperty('properties');
    expect(updates[0].client_name).toBe('Acme Renamed');
  });
});
