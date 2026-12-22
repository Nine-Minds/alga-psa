import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();
const randomUUIDMock = vi.fn(() => 'queue-item-115');

vi.mock('@/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
}));

vi.mock('crypto', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('crypto');
  return {
    ...actual,
    randomUUID: randomUUIDMock,
  };
});

describe('queueAmbiguousEntraMatch', () => {
  beforeEach(() => {
    vi.resetModules();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    randomUUIDMock.mockClear();
    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
  });

  it('T115: inserts queue item with tenant/client context and candidate detail payload', async () => {
    const firstMock = vi.fn(async () => null);
    const insertMock = vi.fn(async () => 1);
    const rawMock = vi.fn((sql: string, args: unknown[]) => ({ sql, args }));

    const knexMock = Object.assign(
      vi.fn((table: string) => {
        if (table !== 'entra_contact_reconciliation_queue') {
          throw new Error(`Unexpected table ${table}`);
        }

        return withTenantScope({
          where: vi.fn(() => ({
            first: firstMock,
          })),
          insert: insertMock,
        });
      }),
      {
        fn: {
          now: vi.fn(() => 'db-now'),
        },
        raw: rawMock,
      }
    );

    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const { queueAmbiguousEntraMatch } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );

    const result = await queueAmbiguousEntraMatch({
      tenantId: 'tenant-115',
      managedTenantId: 'managed-115',
      clientId: 'client-115',
      user: {
        entraTenantId: 'entra-tenant-115',
        entraObjectId: 'entra-object-115',
        userPrincipalName: 'user115@example.com',
        email: 'user115@example.com',
        displayName: 'User 115',
        givenName: 'User',
        surname: '115',
        accountEnabled: true,
        jobTitle: null,
        mobilePhone: null,
        businessPhones: [],
        raw: {},
      },
      candidates: [
        {
          contactNameId: 'contact-115-a',
          clientId: 'client-115',
          email: 'user115@example.com',
          fullName: 'Candidate A',
          isInactive: false,
        },
        {
          contactNameId: 'contact-115-b',
          clientId: 'client-115',
          email: 'user115@example.com',
          fullName: 'Candidate B',
          isInactive: true,
        },
      ],
    });

    expect(result).toEqual({ queueItemId: 'queue-item-115' });
    expect(insertMock).toHaveBeenCalledTimes(1);

    const insertedRow = insertMock.mock.calls[0][0];
    expect(insertedRow).toMatchObject({
      tenant: 'tenant-115',
      queue_item_id: 'queue-item-115',
      managed_tenant_id: 'managed-115',
      client_id: 'client-115',
      entra_tenant_id: 'entra-tenant-115',
      entra_object_id: 'entra-object-115',
      status: 'open',
      created_at: 'db-now',
      updated_at: 'db-now',
    });

    const serializedCandidates = JSON.parse(
      String((insertedRow.candidate_contacts as { args: unknown[] }).args[0])
    );
    expect(serializedCandidates).toEqual([
      {
        contactNameId: 'contact-115-a',
        clientId: 'client-115',
        email: 'user115@example.com',
        fullName: 'Candidate A',
        isInactive: false,
      },
      {
        contactNameId: 'contact-115-b',
        clientId: 'client-115',
        email: 'user115@example.com',
        fullName: 'Candidate B',
        isInactive: true,
      },
    ]);

    const payload = JSON.parse(String((insertedRow.payload as { args: unknown[] }).args[0]));
    expect(payload).toEqual({
      reason: 'multiple_email_matches',
      candidateCount: 2,
    });
  });

  it('scopes open and dismissed lookups by client_id and managed_tenant_id and records mapping revision when provided', async () => {
    const whereFilters: Array<Record<string, unknown>> = [];
    const firstMock = vi.fn(async () => null);
    const insertMock = vi.fn(async () => 1);
    const rawMock = vi.fn((sql: string, args: unknown[]) => ({ sql, args }));

    const knexMock = Object.assign(
      vi.fn(() =>
        withTenantScope({
          where: vi.fn((filter: Record<string, unknown>) => {
            whereFilters.push(filter);
            return { first: firstMock };
          }),
          insert: insertMock,
        })
      ),
      { fn: { now: vi.fn(() => 'db-now') }, raw: rawMock }
    );
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const { queueAmbiguousEntraMatch } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );

    await queueAmbiguousEntraMatch({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      clientId: 'client-a',
      mappingId: 'mapping-a',
      mappingRevision: 4,
      user: {
        entraTenantId: 'entra-tenant-1',
        entraObjectId: 'entra-object-1',
        userPrincipalName: 'dup@example.com',
        email: 'dup@example.com',
        displayName: 'Dup User',
        givenName: null,
        surname: null,
        accountEnabled: true,
        jobTitle: null,
        mobilePhone: null,
        businessPhones: [],
        raw: {},
      },
      candidates: [
        { contactNameId: 'c1', clientId: 'client-a', email: 'dup@example.com', fullName: 'C1', isInactive: false },
        { contactNameId: 'c2', clientId: 'client-a', email: 'dup@example.com', fullName: 'C2', isInactive: false },
      ],
    });

    expect(whereFilters).toEqual([
      {
        entra_tenant_id: 'entra-tenant-1',
        entra_object_id: 'entra-object-1',
        status: 'open',
        client_id: 'client-a',
        managed_tenant_id: 'managed-1',
      },
      {
        entra_tenant_id: 'entra-tenant-1',
        entra_object_id: 'entra-object-1',
        status: 'dismissed',
        client_id: 'client-a',
        managed_tenant_id: 'managed-1',
      },
    ]);

    const insertedRow = insertMock.mock.calls[0][0];
    const payload = JSON.parse(String((insertedRow.payload as { args: unknown[] }).args[0]));
    expect(payload).toEqual({
      reason: 'multiple_email_matches',
      candidateCount: 2,
      mappingId: 'mapping-a',
      mappingRevision: 4,
    });
  });

  it('preserves mappingId and mapping revision when refreshing an open ambiguous queue item', async () => {
    const updateMock = vi.fn(async () => 1);
    const firstMock = vi.fn(async () => ({ queue_item_id: 'queue-existing' }));
    const rawMock = vi.fn((sql: string, args: unknown[]) => ({ sql, args }));

    const knexMock = Object.assign(
      vi.fn(() =>
        withTenantScope({
          where: vi.fn(() => ({
            first: firstMock,
            update: updateMock,
          })),
        })
      ),
      { fn: { now: vi.fn(() => 'db-now') }, raw: rawMock }
    );
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const { queueAmbiguousEntraMatch } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );

    const result = await queueAmbiguousEntraMatch({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      clientId: 'client-a',
      mappingId: 'mapping-a',
      mappingRevision: 5,
      user: {
        entraTenantId: 'entra-tenant-1',
        entraObjectId: 'entra-object-1',
        userPrincipalName: 'dup@example.com',
        email: 'dup@example.com',
        displayName: 'Dup User',
        givenName: null,
        surname: null,
        accountEnabled: true,
        jobTitle: null,
        mobilePhone: null,
        businessPhones: [],
        raw: {},
      } as any,
      candidates: [
        { contactNameId: 'c1', clientId: 'client-a', email: 'dup@example.com', fullName: 'C1', isInactive: false },
        { contactNameId: 'c2', clientId: 'client-a', email: 'dup@example.com', fullName: 'C2', isInactive: false },
      ],
    });

    expect(result).toEqual({ queueItemId: 'queue-existing' });
    expect(updateMock).toHaveBeenCalledTimes(1);
    const update = (updateMock.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    const payload = JSON.parse(String((update.payload as { args: unknown[] }).args[0]));
    expect(payload).toEqual({
      reason: 'multiple_email_matches',
      candidateCount: 2,
      mappingId: 'mapping-a',
      mappingRevision: 5,
    });
  });

  it('rejects foreign-client candidates when queueing an ambiguous match', async () => {
    const { queueAmbiguousEntraMatch } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );

    await expect(
      queueAmbiguousEntraMatch({
        tenantId: 'tenant-1',
        managedTenantId: 'managed-1',
        clientId: 'client-a',
        user: {
          entraTenantId: 'entra-tenant-1',
          entraObjectId: 'entra-object-1',
          userPrincipalName: 'dup@example.com',
          email: 'dup@example.com',
          displayName: 'Dup User',
          givenName: null,
          surname: null,
          accountEnabled: true,
          jobTitle: null,
          mobilePhone: null,
          businessPhones: [],
          raw: {},
        },
        candidates: [
          { contactNameId: 'c1', clientId: 'client-a', email: 'dup@example.com', fullName: 'C1', isInactive: false },
          { contactNameId: 'c2', clientId: 'client-b', email: 'dup@example.com', fullName: 'C2', isInactive: false },
        ],
      })
    ).rejects.toMatchObject({ code: 'FOREIGN_CANDIDATE' });

    expect(createTenantKnexMock).not.toHaveBeenCalled();
  });

  it('S9: restricts open/dismissed ambiguous-match lookups to multiple_email_matches so portal_identity_conflict, ownership_conflict, and excluded_contact_retained rows stay isolated', async () => {
    const rawFilters: Array<{ sql: string; bindings: unknown[] }> = [];
    const firstMock = vi.fn(async () => null);
    const insertMock = vi.fn(async () => 1);
    const rawMock = vi.fn((sql: string, args: unknown[]) => ({ sql, args }));

    const knexMock = Object.assign(
      vi.fn(() => {
        const chain: any = {
          whereRaw: vi.fn((sql: string, bindings: unknown[]) => {
            rawFilters.push({ sql, bindings });
            return chain;
          }),
          andWhereRaw: vi.fn((sql: string, bindings: unknown[]) => {
            rawFilters.push({ sql, bindings });
            return chain;
          }),
          whereNull: vi.fn(() => chain),
          first: firstMock,
        };
        return withTenantScope({
          where: vi.fn(() => chain),
          insert: insertMock,
        });
      }),
      { fn: { now: vi.fn(() => 'db-now') }, raw: rawMock }
    );
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    const { queueAmbiguousEntraMatch } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );

    await queueAmbiguousEntraMatch({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      clientId: 'client-a',
      user: {
        entraTenantId: 'entra-tenant-1',
        entraObjectId: 'entra-object-1',
        userPrincipalName: 'dup@example.com',
        email: 'dup@example.com',
        displayName: 'Dup User',
        givenName: null,
        surname: null,
        accountEnabled: true,
        jobTitle: null,
        mobilePhone: null,
        businessPhones: [],
        raw: {},
      },
      candidates: [
        { contactNameId: 'c1', clientId: 'client-a', email: 'dup@example.com', fullName: 'C1', isInactive: false },
        { contactNameId: 'c2', clientId: 'client-a', email: 'dup@example.com', fullName: 'C2', isInactive: false },
      ],
    });

    expect(rawFilters).toEqual([
      {
        sql: "coalesce(payload->>'reason', 'multiple_email_matches') = ?",
        bindings: ['multiple_email_matches'],
      },
      {
        sql: "coalesce(payload->>'reason', 'multiple_email_matches') = ?",
        bindings: ['multiple_email_matches'],
      },
    ]);
    expect(insertMock).toHaveBeenCalledTimes(1);
  });
});
