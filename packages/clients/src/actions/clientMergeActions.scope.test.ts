import { beforeEach, describe, expect, it, vi } from 'vitest';

const { engine, readable } = vi.hoisted(() => ({
  engine: { previewClientMerge: vi.fn(), executeClientMerge: vi.fn() },
  readable: new Set<string>(),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_knex: unknown, run: (trx: unknown) => unknown) => run({}),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: unknown[]) => action({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: async (_resource: string, clientId: string) => readable.has(clientId) }),
}));
vi.mock('@alga-psa/authorization/recordMutationAuthorization', async (original) => {
  const actual = await original<typeof import('@alga-psa/authorization/recordMutationAuthorization')>();
  return {
    ...actual,
    // Stands in for the scoped lock the merge takes: an out-of-scope client is not found.
    authorizeRecordMutation: async (_trx: unknown, { recordId }: { recordId: string }) => {
      if (!readable.has(recordId)) throw new actual.RecordMutationNotFoundError('client');
    },
  };
});
vi.mock('@alga-psa/shared/billingClients/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
vi.mock('@alga-psa/shared/models/contactMutationCommands', () => ({ authorizeContactReparenting: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/workflow-streams', () => ({ buildClientMergedPayload: vi.fn() }));
vi.mock('../lib/authHelpers', () => ({ assertMspPermission: vi.fn(), getAnalyticsAsync: vi.fn() }));
vi.mock('../lib/clientMergeEngine', () => ({ ...engine, ClientMergeBlockedError: class extends Error {}, applyExternalRemaps: vi.fn() }));

import { mergeClientIntoParent, previewClientMerge } from './clientMergeActions';

const input = { sourceClientId: 'source', targetClientId: 'target' };

beforeEach(() => {
  vi.clearAllMocks();
  readable.clear();
});

describe('client scope of a merge', () => {
  it.each(['source', 'target'])('refuses the preview and the merge when only the %s client is in scope', async (clientId) => {
    readable.add(clientId);
    const notFound = { messageKey: 'msp/clients:errors.client.notFound' };
    expect(await previewClientMerge(input)).toMatchObject(notFound);
    expect(await mergeClientIntoParent(input)).toMatchObject(notFound);
    expect(engine.previewClientMerge).not.toHaveBeenCalled();
    expect(engine.executeClientMerge).not.toHaveBeenCalled();
  });

  it('previews two clients that are both in scope', async () => {
    readable.add('source').add('target');
    engine.previewClientMerge.mockResolvedValue({ blockers: [] });
    expect(await previewClientMerge(input)).toEqual({ blockers: [] });
  });
});
