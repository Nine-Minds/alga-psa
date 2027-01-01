import { beforeEach, describe, expect, it, vi } from 'vitest';

const { engine, readable, canMergeRmm } = vi.hoisted(() => ({
  engine: { previewClientMerge: vi.fn(), executeClientMerge: vi.fn() },
  readable: new Set<string>(),
  canMergeRmm: vi.fn(),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_knex: unknown, run: (trx: unknown) => unknown) => run({}),
}));
vi.mock('@alga-psa/auth', () => ({
  getApiKeyUserOverride: () => undefined,
  withAuth: (action: any) => (...args: unknown[]) => action({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: async (_resource: string, clientId: string) => readable.has(clientId) }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/workflow-streams', () => ({ buildClientMergedPayload: vi.fn() }));
vi.mock('../lib/authHelpers', () => ({ assertMspPermission: vi.fn(), getAnalyticsAsync: vi.fn() }));
vi.mock('../lib/clientMergeRmmAuthorization', () => ({
  canMergeClientRmmRecords: canMergeRmm,
  CLIENT_MERGE_RMM_DENIED: 'Permission denied: Cannot merge RMM records',
}));
vi.mock('../lib/clientMergeEngine', () => ({ ...engine, ClientMergeBlockedError: class extends Error {}, applyExternalRemaps: vi.fn() }));

import { mergeClientIntoParent, previewClientMerge } from './clientMergeActions';

const input = { sourceClientId: 'source', targetClientId: 'target' };

beforeEach(() => {
  vi.clearAllMocks();
  readable.clear();
  canMergeRmm.mockResolvedValue(true);
});

describe('client scope of a merge', () => {
  it.each(['source', 'target'])('refuses the preview and the merge when only the %s client is in scope', async (clientId) => {
    readable.add(clientId);
    expect(await previewClientMerge(input)).toHaveProperty('permissionError');
    expect(await mergeClientIntoParent(input)).toHaveProperty('permissionError');
    expect(engine.previewClientMerge).not.toHaveBeenCalled();
    expect(engine.executeClientMerge).not.toHaveBeenCalled();
    expect(canMergeRmm).not.toHaveBeenCalled();
  });

  it('previews two clients that are both in scope', async () => {
    readable.add('source').add('target');
    engine.previewClientMerge.mockResolvedValue({ blockers: [] });
    expect(await previewClientMerge(input)).toEqual({ blockers: [] });
  });

  it('still asks the RMM question once both clients are in scope', async () => {
    readable.add('source').add('target');
    canMergeRmm.mockResolvedValue(false);
    expect(await previewClientMerge(input)).toHaveProperty('permissionError');
    expect(await mergeClientIntoParent(input)).toHaveProperty('permissionError');
    expect(canMergeRmm).toHaveBeenCalledTimes(2);
    expect(engine.previewClientMerge).not.toHaveBeenCalled();
    expect(engine.executeClientMerge).not.toHaveBeenCalled();
  });
});
