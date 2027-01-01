import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/authorization/recordMutationAuthorization', async (original) => {
  const actual = await original<typeof import('@alga-psa/authorization/recordMutationAuthorization')>();
  return {
    ...actual,
    // Stands in for the scoped lock: an out-of-scope record is not found.
    authorizeRecordMutation: async (trx: any, { resourceType, recordId }: { resourceType: 'client' | 'contact'; recordId: string }) => {
      if (!await scopePermitsMock(resourceType, recordId)) throw new actual.RecordMutationNotFoundError(resourceType);
      return resourceType === 'client'
        ? trx('clients').where({ client_id: recordId }).first()
        : trx('contacts').where({ contact_name_id: recordId }).first();
    },
  };
});

const hasPermissionAsyncMock = vi.fn();
const createTenantKnexMock = vi.fn(async () => ({ knex: {} as any }));
const tenantDbMock = vi.fn((conn: any, _tenant?: string) => ({
  table: (table: string) => conn(table),
}));
const withTransactionMock = vi.fn();
const scopePermitsMock = vi.fn(async (_resource: string, _id: string) => true);

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: () => createTenantKnexMock(),
  tenantDb: (conn: any, tenant: string) => tenantDbMock(conn, tenant),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
  withOptionalAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: (resource: string, id: string) => scopePermitsMock(resource, id) }),
}));

vi.mock('../../lib/authHelpers', () => ({
  hasPermissionAsync: (...args: any[]) => hasPermissionAsyncMock(...args),
  isMspUser: (user: any) => user?.user_type === 'internal',
  isClientPortalUser: (user: any) => user?.user_type === 'client',
  hasMspPermission: async (user: any, resource: string, action: string, db?: any) =>
    user?.user_type === 'internal' && await hasPermissionAsyncMock(user, resource, action, db),
  assertMspPermission: async (user: any, resource: string, action: string, message: string, db?: any) => {
    if (!(user?.user_type === 'internal' && await hasPermissionAsyncMock(user, resource, action, db))) {
      throw new Error(message);
    }
  },
  assertMspOrClientPortalOwnClientPermission: async (user: any, _tenant: string, _clientId: string, resource: string, action: string, message: string, db?: any) => {
    if (!(user?.user_type === 'internal' && await hasPermissionAsyncMock(user, resource, action, db))) {
      throw new Error(message);
    }
  },
}));

vi.mock('@alga-psa/tags/actions', () => ({
  createTag: vi.fn(),
}));

vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({
  deleteEntityTags: vi.fn(),
}));

vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: {},
}));

vi.mock('../../lib/documentsHelpers', () => ({
  getContactAvatarUrlsBatchAsync: vi.fn(),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  buildContactArchivedPayload: vi.fn(),
  buildContactCreatedPayload: vi.fn(),
  buildContactUpdatedPayload: vi.fn(),
}));

describe('contactActions contact group assignment guardrails', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasPermissionAsyncMock.mockResolvedValue(true);
  });

  it('T026: cannot put a contact in a group outside their client', async () => {
    const groupWhereMock = vi.fn(() => ({ whereIn: () => ({ pluck: async () => ['group-own'] }) }));
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<unknown>) => callback((table: string) => {
      if (table === 'contacts') {
        return { where: () => ({ forUpdate: () => ({ first: async () => ({ client_id: 'client-a' }) }), first: async () => ({ contact_name_id: 'contact-1', client_id: 'client-a' }) }) };
      }
      if (table === 'clients') return { where: () => ({ first: async () => ({ client_id: 'client-a' }) }) };
      if (table === 'client_portal_visibility_groups') return { where: groupWhereMock };
      // No write may reach the memberships.
      throw new Error(`Unexpected table: ${table}`);
    }));

    const { setContactGroupsForContact } = await import('./contactActions');

    await expect(
      setContactGroupsForContact('contact-1', ['group-own', 'group-cross-client'])
    ).resolves.toEqual({
      actionError: 'Assigned contact group is invalid for this contact',
      messageKey: 'msp/contacts:errors.contact.assignedGroupInvalid',
      messageParams: {},
    });

    expect(groupWhereMock).toHaveBeenCalledWith({ client_id: 'client-a' });
  }, 15_000);

  it('a contact outside the caller\'s client scope reads as not found and is never written', async () => {
    const tables: string[] = [];
    // The client is allowed, the contact is not.
    scopePermitsMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<unknown>) =>
      callback((table: string) => {
        tables.push(table);
        const row = { contact_name_id: 'contact-1', client_id: 'client-a' };
        return { where: () => ({ first: async () => row }) };
      }));

    const { setContactGroupsForContact } = await import('./contactActions');

    await expect(setContactGroupsForContact('contact-1', [])).resolves.toMatchObject({
      messageKey: 'msp/contacts:errors.contact.notFound',
    });
    expect(scopePermitsMock).toHaveBeenCalledWith('contact', 'contact-1');
    expect(tables).not.toContain('client_portal_visibility_group_contacts');
  });
});
