import { beforeEach, describe, expect, it, vi } from 'vitest';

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

  it('T026: cannot assign a contact to a visibility group outside their client', async () => {
    const contactsWhereMock = vi.fn(() => ({
      first: vi.fn(async () => ({ contact_name_id: 'contact-1', client_id: 'client-a' })),
      update: vi.fn(async () => 1)
    }));
    const groupWhereMock = vi.fn(() => ({ first: vi.fn(async () => undefined) }));

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<unknown>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return { where: contactsWhereMock };
        }

        if (table === 'client_portal_visibility_groups') {
          return { where: groupWhereMock };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { assignClientPortalVisibilityGroupToContact } = await import('./contactActions');

    await expect(
      assignClientPortalVisibilityGroupToContact('contact-1', 'group-cross-client')
    ).resolves.toEqual({
      actionError: 'Assigned contact group is invalid for this contact',
      messageKey: 'msp/contacts:errors.contact.assignedGroupInvalid',
      messageParams: {},
    });

    expect(contactsWhereMock).toHaveBeenCalled();
    expect(groupWhereMock).toHaveBeenCalled();
  }, 15_000);

  it('a contact outside the caller\'s client scope reads as not found and is never assigned', async () => {
    const updateMock = vi.fn(async () => 1);
    scopePermitsMock.mockResolvedValueOnce(false);
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<unknown>) =>
      callback(() => ({
        where: () => ({ first: async () => ({ contact_name_id: 'contact-1', client_id: 'client-a' }), update: updateMock }),
      })));

    const { assignClientPortalVisibilityGroupToContact } = await import('./contactActions');

    await expect(assignClientPortalVisibilityGroupToContact('contact-1', null)).resolves.toMatchObject({
      messageKey: 'msp/contacts:errors.contact.notFound',
    });
    expect(scopePermitsMock).toHaveBeenCalledWith('contact', 'contact-1');
    expect(updateMock).not.toHaveBeenCalled();
  });
});
