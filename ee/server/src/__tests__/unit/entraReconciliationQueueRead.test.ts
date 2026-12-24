import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();
const requireEntraAccessMock = vi.fn();
const listOpenEntraReconciliationQueueMock = vi.fn();
const listIncompleteEntraTransitionReconciliationsMock = vi.fn();

vi.mock('@/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
}));

vi.mock('@ee/app/api/integrations/entra/_guards', () => ({
  requireEntraAccess: requireEntraAccessMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/transitionEffectsLedger', () => ({
  listIncompleteEntraTransitionReconciliations: listIncompleteEntraTransitionReconciliationsMock,
}));

function buildChain(rows: unknown[]) {
  const chain: Record<string, any> = {
    where: vi.fn(() => chain),
    whereIn: vi.fn(() => chain),
    orderBy: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    select: vi.fn(() => chain),
    then: (resolve: (val: unknown) => unknown, reject?: (err: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

describe('Entra reconciliation queue read enrichment (S15)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
  });

  it('enriches open queue rows with client names, directory display/domain, competing owners, prior owner, and group display names', async () => {
    const queueRows = [
      {
        queue_item_id: 'q-conflict',
        managed_tenant_id: 'managed-1',
        client_id: null,
        entra_tenant_id: 'entra-1',
        entra_object_id: 'obj-1',
        user_principal_name: 'alice@holding.test',
        display_name: 'Alice Overlap',
        email: 'alice@holding.test',
        candidate_contacts: [],
        status: 'open',
        created_at: new Date('2026-12-24T00:00:00.000Z'),
        payload: {
          reason: 'ownership_conflict',
          groupDisplayNames: { 'grp-alpha': 'Alpha Staff' },
          priorOwner: {
            linkId: 'link-1',
            clientId: 'client-a',
            contactNameId: 'contact-a1',
            isActive: true,
          },
          competingOwners: [
            {
              mappingId: 'map-a',
              clientId: 'client-a',
              matchedCriteria: {
                legacyUnrestricted: false,
                groupIds: ['grp-alpha'],
                mailDomains: ['holding.test'],
                upnSuffixes: [],
                departments: [],
                companyNames: [],
              },
            },
            {
              mappingId: 'map-b',
              clientId: 'client-b',
              matchedCriteria: {
                legacyUnrestricted: false,
                groupIds: [],
                mailDomains: [],
                upnSuffixes: ['holding.test'],
                departments: ['Ops'],
                companyNames: [],
              },
            },
          ],
        },
      },
    ];

    const knexMock = vi.fn((table: string) => {
      if (table === 'entra_contact_reconciliation_queue') return withTenantScope(buildChain(queueRows));
      if (table === 'clients') {
        return withTenantScope(
          buildChain([
            { client_id: 'client-a', client_name: 'Alpha Co' },
            { client_id: 'client-b', client_name: 'Beta LLC' },
          ])
        );
      }
      if (table === 'entra_managed_tenants') {
        return withTenantScope(
          buildChain([
            {
              managed_tenant_id: 'managed-1',
              display_name: 'Shared Holding Corp',
              primary_domain: 'holding.test',
            },
          ])
        );
      }
      throw new Error(`Unexpected table ${table}`);
    }) as any;

    const { listOpenEntraReconciliationQueueWithDb } = await import(
      '@ee/lib/integrations/entra/reconciliationQueueService'
    );
    const items = await listOpenEntraReconciliationQueueWithDb(knexMock, 'tenant-1', 50);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      queueItemId: 'q-conflict',
      reason: 'ownership_conflict',
      directoryDisplayName: 'Shared Holding Corp',
      directoryPrimaryDomain: 'holding.test',
      priorOwner: {
        clientId: 'client-a',
        clientName: 'Alpha Co',
        isActive: true,
      },
      competingOwners: [
        {
          clientId: 'client-a',
          clientName: 'Alpha Co',
          matchedCriteria: {
            groups: [{ id: 'grp-alpha', displayName: 'Alpha Staff' }],
            mailDomains: ['holding.test'],
          },
        },
        {
          clientId: 'client-b',
          clientName: 'Beta LLC',
          matchedCriteria: {
            upnSuffixes: ['holding.test'],
            departments: ['Ops'],
          },
        },
      ],
    });
  });

  it('GET /api/integrations/entra/reconciliation-queue returns items and contact-enriched incompleteReconciliations', async () => {
    requireEntraAccessMock.mockResolvedValue({ tenantId: 'tenant-1', userId: 'user-1' });
    const knexMock = vi.fn((table: string) => {
      if (table === 'entra_contact_reconciliation_queue') return withTenantScope(buildChain([]));
      if (table === 'contacts') {
        return withTenantScope(
          buildChain([{ contact_name_id: 'contact-1', full_name: 'Casey Contact', email: 'casey@alpha.test' }])
        );
      }
      if (table === 'entra_managed_tenants') {
        return withTenantScope(
          buildChain([{ managed_tenant_id: 'managed-1', display_name: 'Shared Corp', primary_domain: 'shared.test' }])
        );
      }
      throw new Error(`Unexpected table ${table}`);
    }) as any;
    createTenantKnexMock.mockResolvedValue({ knex: knexMock });

    listIncompleteEntraTransitionReconciliationsMock.mockResolvedValue([
      {
        effectId: 'eff-1',
        transitionId: 'tx-1',
        transitionKind: 'transfer',
        linkId: 'link-1',
        linkStatus: 'pending_reconciliation',
        linkIsActive: false,
        managedTenantId: 'managed-1',
        entraTenantId: 'entra-1',
        entraObjectId: 'obj-1',
        phase: 'block',
        effectType: 'co_managed_seat_reconciliation',
        status: 'failed',
        attemptCount: 5,
        maxAttempts: 5,
        lastError: 'Seat service unavailable',
        lastErrorCode: 'SERVICE_ERROR',
        sourceClientId: 'client-a',
        sourceClientName: 'Alpha Co',
        destinationClientId: 'client-b',
        destinationClientName: 'Beta LLC',
        sourceContactNameId: 'contact-1',
        destinationContactNameId: null,
        snapshotId: null,
        snapshotRevision: null,
        syncRunId: null,
        payload: {},
        blockedByIncompleteBlockPhase: false,
        exhausted: true,
        manualReviewRequired: true,
        nextAttemptAt: null,
        lastAttemptedAt: null,
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
    ]);

    const { GET } = await import(
      '@ee/app/api/integrations/entra/reconciliation-queue/route'
    );
    const response = await GET(new Request('https://localhost/api/integrations/entra/reconciliation-queue?limit=25'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data.items).toEqual([]);
    expect(body.data.incompleteReconciliations).toHaveLength(1);
    expect(body.data.incompleteReconciliations[0]).toMatchObject({
      effectId: 'eff-1',
      personDisplayName: 'Casey Contact',
      personEmail: 'casey@alpha.test',
      directoryDisplayName: 'Shared Corp',
      directoryPrimaryDomain: 'shared.test',
      sourceClientName: 'Alpha Co',
      destinationClientName: 'Beta LLC',
      exhausted: true,
      manualReviewRequired: true,
    });
    void listOpenEntraReconciliationQueueMock;
  });
});
