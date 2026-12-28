import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authorizeRecordMutationMock = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/authorization/recordMutationAuthorization', async (original) => ({
  ...(await original<typeof import('@alga-psa/authorization/recordMutationAuthorization')>()),
  authorizeRecordMutation: authorizeRecordMutationMock,
}));

const hasMspPermissionMock = vi.fn();
const createTenantKnexMock = vi.fn();
const startEntraTenantSyncWorkflowMock = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: unknown) => fn,
}));

vi.mock('../lib/authHelpers', () => ({
  hasMspPermission: hasMspPermissionMock,
  isClientPortalUser: vi.fn(() => false),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  withTransaction: (knex: unknown, work: (trx: unknown) => unknown) => work(knex),
  tenantDb: (knex: any) => ({
    table: (name: string) => knex(name),
    tenantJoin: (q: any) => q,
  }),
}));

vi.mock('@enterprise/lib/integrations/entra/entraWorkflowClient', () => ({
  startEntraTenantSyncWorkflow: startEntraTenantSyncWorkflowMock,
}));

describe('startClientEntraSync (EE versioned seam + CE inert guard)', () => {
  const originalEdition = process.env.EDITION;
  const originalPublicEdition = process.env.NEXT_PUBLIC_EDITION;

  beforeEach(() => {
    vi.resetModules();
    hasMspPermissionMock.mockReset().mockResolvedValue(true);
    createTenantKnexMock.mockReset();
    authorizeRecordMutationMock.mockReset().mockResolvedValue({ client_id: 'client-1' });
    startEntraTenantSyncWorkflowMock.mockReset();

    const query: any = {
      where: vi.fn(() => query),
      first: vi.fn(async () => ({ managed_tenant_id: 'managed-1' })),
    };
    createTenantKnexMock.mockResolvedValue({ knex: vi.fn(() => query) });
  });

  afterEach(() => {
    if (originalEdition === undefined) delete process.env.EDITION;
    else process.env.EDITION = originalEdition;
    if (originalPublicEdition === undefined) delete process.env.NEXT_PUBLIC_EDITION;
    else process.env.NEXT_PUBLIC_EDITION = originalPublicEdition;
  });

  it('passes versioned single-client request into startEntraTenantSyncWorkflow in Enterprise Edition', async () => {
    process.env.EDITION = 'ee';
    startEntraTenantSyncWorkflowMock.mockResolvedValue({
      available: true,
      workflowId: 'wf-1',
      runId: 'run-1',
    });

    const { startClientEntraSync } = await import('./entraClientSyncActions');
    const result = await (startClientEntraSync as any)(
      { user_id: 'user-1', user_type: 'internal' },
      { tenant: 'tenant-1' },
      { clientId: 'client-1' }
    );

    expect(result).toEqual({
      success: true,
      data: {
        accepted: true,
        scope: 'single-client',
        runId: 'run-1',
        workflowId: 'wf-1',
        error: null,
      },
    });
    expect(startEntraTenantSyncWorkflowMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      managedTenantId: 'managed-1',
      clientId: 'client-1',
      inputVersion: 2,
      actor: { userId: 'user-1' },
    });
  });

  it('refuses a client outside the bundle before resolving its mapping or dispatching a sync', async () => {
    process.env.EDITION = 'ee';
    const { RecordMutationNotFoundError } = await import('@alga-psa/authorization/recordMutationAuthorization');
    authorizeRecordMutationMock.mockRejectedValue(new RecordMutationNotFoundError('client'));
    const { startClientEntraSync } = await import('./entraClientSyncActions');
    const result = await (startClientEntraSync as any)(
      { user_id: 'user-1', user_type: 'internal' },
      { tenant: 'tenant-1' },
      { clientId: 'client-1' },
    );
    expect(result).toMatchObject({ success: false });
    const { knex } = await createTenantKnexMock.mock.results[0].value;
    expect(knex).not.toHaveBeenCalled();
    expect(startEntraTenantSyncWorkflowMock).not.toHaveBeenCalled();
  });

  it('stays inert in Community Edition without invoking Enterprise workflow client', async () => {
    process.env.EDITION = 'community';
    process.env.NEXT_PUBLIC_EDITION = 'community';

    const { startClientEntraSync } = await import('./entraClientSyncActions');
    const result = await (startClientEntraSync as any)(
      { user_id: 'user-1', user_type: 'internal' },
      { tenant: 'tenant-1' },
      { clientId: 'client-1' }
    );

    expect(result).toEqual({
      success: false,
      error: 'Microsoft Entra integration is only available in Enterprise Edition.',
    });
    expect(startEntraTenantSyncWorkflowMock).not.toHaveBeenCalled();
  });
});
