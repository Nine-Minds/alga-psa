import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { authorizeRecordMutation, RecordMutationNotFoundError } from './recordMutationAuthorization';

const { permits, probe, resolveSubject, resolveRules, table } = vi.hoisted(() => ({
  permits: vi.fn(), probe: vi.fn(), resolveSubject: vi.fn(), resolveRules: vi.fn(), table: vi.fn(),
}));
vi.mock('@alga-psa/db', () => ({ tenantDb: () => ({ table }) }));
vi.mock('./clientScopeAuthorization', () => ({
  createClientScopeContext: async (_trx: unknown, _tenant: string, _user: unknown) => ({ permits }),
}));
vi.mock('./subject/tenantScope', () => ({ probeTenantAuthorizationScope: probe }));
vi.mock('./subject/resolver', () => ({ resolveAuthorizationSubject: resolveSubject }));
vi.mock('./bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: resolveRules }));

const trx = {} as Knex.Transaction;
const input = {
  tenant: 'tenant',
  user: { user_id: 'owner', user_type: 'internal', apiKeyId: 'narrower-key' },
  resourceType: 'contact',
  action: 'delete',
  recordId: 'contact',
} as const;

describe('transaction-bound record mutation authorization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    const row = { contact_name_id: 'contact', client_id: 'client' };
    table.mockReturnValue({
      where: () => ({ forUpdate: () => ({ first: async () => row }) }),
    });
    permits.mockResolvedValue(true);
    probe.mockResolvedValue({ publishedAssignments: true, resolverSubjects: false });
    resolveSubject.mockResolvedValue({
      tenant: input.tenant, userId: 'owner', apiKeyId: 'narrower-key', userType: 'internal',
      roleIds: [], teamIds: [], managedUserIds: [], clientPortfolioClientIds: [],
    });
    resolveRules.mockResolvedValue([]);
  });

  it('conceals read denial before evaluating the action', async () => {
    permits.mockResolvedValue(false);
    await expect(authorizeRecordMutation(trx, input)).rejects.toBeInstanceOf(RecordMutationNotFoundError);
    expect(permits).toHaveBeenCalledWith('contact', input.recordId);
    expect(resolveSubject).not.toHaveBeenCalled();
  });

  it('propagates subject and rule load failures', async () => {
    resolveSubject.mockRejectedValueOnce(new Error('subject unavailable'));
    await expect(authorizeRecordMutation(trx, input)).rejects.toThrow('subject unavailable');
    resolveRules.mockRejectedValueOnce(new Error('rules unavailable'));
    await expect(authorizeRecordMutation(trx, input)).rejects.toThrow('rules unavailable');
  });

  it('honors delete aliases and refuses an action the API-key rules exclude', async () => {
    resolveRules.mockResolvedValue([
      { id: 'read-contact', resource: 'contact', action: 'read', templateKey: 'selected_clients', selectedClientIds: ['client'] },
      { id: 'update-contact', resource: 'contact', action: 'update', templateKey: 'selected_clients', selectedClientIds: ['other-client'] },
    ]);
    await expect(authorizeRecordMutation(trx, input)).rejects.toBeInstanceOf(RecordMutationNotFoundError);
  });

  it('evaluates the locked record with the API key identity', async () => {
    await expect(authorizeRecordMutation(trx, input)).resolves.toMatchObject({ client_id: 'client' });
    expect(resolveSubject).toHaveBeenCalledWith(trx, expect.objectContaining({ user: input.user }));
    expect(resolveRules).toHaveBeenCalledWith(trx, expect.objectContaining({
      subject: expect.objectContaining({ apiKeyId: 'narrower-key' }),
      record: { id: 'contact', clientId: 'client' },
      resource: { type: 'contact', action: 'delete' },
    }));
  });
});
