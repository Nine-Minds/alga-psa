import type { Knex } from 'knex';
import type { CreateContactAsParams } from '@alga-psa/shared/models/contactCreateCommand';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The client-scope create gate needs a real connection; it is covered by the T008 integration test.
// The create command's gate and duplicate lookup need a real connection; they are covered by the
// contactCreateCommand integration tests. Here the command only hands the input on to the mocked model.
vi.mock('@alga-psa/shared/models/contactCreateCommand', () => ({
  assertContactCreateAllowed: vi.fn(async () => undefined),
  isContactEmailInUseError: (error: unknown) => (error as { code?: unknown } | null)?.code === 'CONTACT_EMAIL_IN_USE',
  createContactAs: (trx: unknown, { tenant, input, identifyConflictingEmailRow }: CreateContactAsParams) =>
    createContactMock(input, tenant, trx, { identifyConflictingEmailRow }),
}));

const createTenantKnexMock = vi.fn(async () => ({ knex: {} as any }));
const withTransactionMock = vi.fn();
const assertMspPermissionMock = vi.fn();
const createContactMock = vi.fn();
const getContactByIdMock = vi.fn();
const updateContactMock = vi.fn();
const permitsMock = vi.fn();
const resolveOwnershipMock = vi.fn();
const hasMspPermissionMock = vi.fn();

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: () => createTenantKnexMock(),
  tenantDb: (conn: any) => ({
    table: (table: string) => conn(table),
  }),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
  withOptionalAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));

// The read-scope check the conflict message uses to decide whether it may name the owner's client.
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: vi.fn(async () => ({
    permits: (...args: any[]) => permitsMock(...args),
    narrowing: async () => ({ narrowed: false, apply: (query: any) => query }),
  })),
  // The shared record-read decision, composed from the same permission and scope mocks it consults.
  permitsContactRecordRead: async (_conn: unknown, _tenant: string, user: any, record: { contactNameId: string; clientId: string | null }) => {
    if (user?.user_type === 'client') return false;
    if (!(await hasMspPermissionMock(user, 'contact', 'read'))) return false;
    if (record.clientId && !(await hasMspPermissionMock(user, 'client', 'read'))) return false;
    if (record.clientId && !(await permitsMock('client', record.clientId))) return false;
    return Boolean(await permitsMock('contact', record.contactNameId));
  },
}));

// The resolver has its own suites; here it only supplies the owner the update pre-check would find.
vi.mock('@alga-psa/shared/models/contactEmailOwnership', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  resolveContactEmailOwnership: (...args: any[]) => resolveOwnershipMock(...args),
}));

vi.mock('../../lib/authHelpers', () => ({
  assertMspPermission: (...args: any[]) => assertMspPermissionMock(...args),
  hasMspPermission: (...args: any[]) => hasMspPermissionMock(...args),
  isClientPortalUser: vi.fn(() => false),
  isMspUser: vi.fn(() => true),
  assertMspOrClientPortalOwnClientPermission: vi.fn(),
}));

vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: {
    createContact: (...args: any[]) => createContactMock(...args),
    getContactById: (...args: any[]) => getContactByIdMock(...args),
    updateContact: (...args: any[]) => updateContactMock(...args),
  },
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  actionError: (message: string) => ({ actionError: message }),
  permissionError: (message: string) => ({ permissionError: message }),
}));

vi.mock('@alga-psa/core', () => ({
  isEnterprise: false,
  unparseCSV: vi.fn(),
}));

vi.mock('@alga-psa/core/server', () => ({
  deleteEntityWithValidation: vi.fn(),
}));

vi.mock('../../lib/documentsHelpers', () => ({
  getContactAvatarUrlsBatchAsync: vi.fn(async () => new Map()),
}));

vi.mock('@alga-psa/tags/actions', () => ({
  createTag: vi.fn(),
}));

vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({
  deleteEntityTags: vi.fn(),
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

// Static import (vi.mock calls are hoisted above it): the module graph is loaded once at
// collection time instead of inside a test body, where a cold import under CI load can
// exceed the per-test timeout.
import { addContact, createClientContact, updateContact } from './contactActions';
import { EmailOwnershipError } from '@alga-psa/shared/models/contactEmailOwnership';

function additionalEmailUniqueError() {
  return Object.assign(
    new Error('duplicate key value violates unique constraint "ux_contact_additional_email_addresses_tenant_normalized_email"'),
    {
      code: '23505',
      constraint: 'ux_contact_additional_email_addresses_tenant_normalized_email',
    }
  );
}

describe('contact action email conflict handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps queued *Once implementations; reset them so a value queued by one
    // test can never be consumed by the next.
    for (const mock of [assertMspPermissionMock, createContactMock, getContactByIdMock, updateContactMock, permitsMock, resolveOwnershipMock, hasMspPermissionMock]) {
      mock.mockReset();
    }
    assertMspPermissionMock.mockResolvedValue(undefined);
    hasMspPermissionMock.mockResolvedValue(true);
    permitsMock.mockResolvedValue(true);
    resolveOwnershipMock.mockResolvedValue(null);
    withTransactionMock.mockImplementation(async (_db: unknown, callback: (trx: unknown) => Promise<unknown>) =>
      callback({} as any)
    );
  });

  it('returns a create-contact EMAIL_EXISTS result for duplicate additional email addresses', async () => {
    createContactMock.mockRejectedValueOnce(additionalEmailUniqueError());

    await expect(addContact({
      full_name: 'Alice Example',
      email: 'alice@example.com',
      additional_email_addresses: [
        { email_address: 'billing@example.com', canonical_type: 'work' },
      ],
    })).resolves.toEqual({
      success: false,
      error: 'EMAIL_EXISTS: A contact with this email address already exists in the system',
    });
  });

  it.each([
    ['additional', 1, additionalEmailUniqueError()],
    ['primary', 0, new Error('An additional email address already exists as a contact primary email in this tenant')],
  ] as const)('returns only the submitted row and generic refusal when it conflicts with another %s email', async (_, index, conflict) => {
    const { ContactModel } = await vi.importActual<typeof import('@alga-psa/shared/models/contactModel')>(
      '@alga-psa/shared/models/contactModel'
    );
    const insert = vi.fn(async (row: { display_order?: number }) => {
      if (row.display_order === index) throw conflict;
    });
    const trx = () => ({
      where: vi.fn().mockReturnThis(),
      first: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn(),
      insert,
    });
    createContactMock.mockImplementationOnce((input, tenant, _trx, options) =>
      ContactModel.createContact(input, tenant, trx as unknown as Knex.Transaction, options)
    );

    await expect(addContact({
      full_name: 'Alice Example',
      email: 'alice@example.com',
      additional_email_addresses: [
        { email_address: 'unique@example.com', canonical_type: 'work' },
        { email_address: 'billing@example.com', canonical_type: 'work' },
      ],
    })).resolves.toEqual({
      success: false,
      error: 'EMAIL_EXISTS: This email address is already in use.',
      errorKey: 'msp/contacts:errors.contact.emailInUse',
      additionalEmailIndex: index,
    });
  });

  it('F014: maps the create command\'s in-use refusal to the generic text and a stable key, naming no one', async () => {
    createContactMock.mockRejectedValueOnce(Object.assign(
      new Error('EMAIL_EXISTS: This email address is already in use'),
      { code: 'CONTACT_EMAIL_IN_USE' },
    ));

    await expect(addContact({
      full_name: 'Alice Example',
      email: 'alice@example.com',
    })).resolves.toEqual({
      success: false,
      error: 'EMAIL_EXISTS: This email address is already in use.',
      errorKey: 'msp/contacts:errors.contact.emailInUse',
    });
  });

  it('keeps an in-scope duplicate on the plain EMAIL_EXISTS result, with no key', async () => {
    createContactMock.mockRejectedValueOnce(new Error('EMAIL_EXISTS: A contact with this email address already exists in the system'));

    const result = await addContact({ full_name: 'Alice Example', email: 'alice@example.com' });
    expect(result).toEqual({
      success: false,
      error: 'EMAIL_EXISTS: A contact with this email address already exists in the system',
    });
  });

  it('returns a create-contact permission result when the caller cannot create contacts', async () => {
    assertMspPermissionMock.mockRejectedValueOnce(new Error('Permission denied: Cannot create contacts'));

    await expect(addContact({
      full_name: 'Alice Example',
      email: 'alice@example.com',
    })).resolves.toEqual({
      success: false,
      error: 'Permission denied: Cannot create contacts',
    });

    expect(createContactMock).not.toHaveBeenCalled();
  });

  it('returns an update-contact action error for duplicate additional email addresses', async () => {
    getContactByIdMock.mockResolvedValueOnce({
      contact_name_id: 'contact-1',
      email: 'alice@example.com',
      additional_email_addresses: [],
    });
    updateContactMock.mockRejectedValueOnce(additionalEmailUniqueError());

    await expect(updateContact({
      contact_name_id: 'contact-1',
      full_name: 'Alice Example',
      additional_email_addresses: [
        { email_address: 'billing@example.com', canonical_type: 'work' },
      ],
    })).resolves.toEqual({
      actionError: 'A contact with this email address already exists in the system',
    });
  });

  describe('names the contact that owns the email', () => {
    const owner = (overrides: Record<string, unknown> = {}) => ({
      kind: 'primary' as const,
      email: 'owner@example.com',
      contactNameId: 'owner-1',
      clientId: 'client-other',
      fullName: 'Benjamin Dixon',
      clientName: 'Muscle Corp',
      isInactive: false,
      ...overrides,
    });
    const addAlice = () => addContact({ full_name: 'Alice Example', email: 'ben@muscle.ca' });

    it('cross-client owner: names the contact and the client when the caller may read that client', async () => {
      createContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner()));

      await expect(addAlice()).resolves.toEqual({
        success: false,
        error: 'EMAIL_EXISTS: This email address already belongs to Benjamin Dixon at Muscle Corp.',
      });
      expect(permitsMock).toHaveBeenCalledWith('client', 'client-other');
    });

    it('cross-client owner: keeps main\'s generic text and names neither contact nor client when the caller is out of scope', async () => {
      createContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner()));
      permitsMock.mockImplementation(async (resource: string) => resource !== 'client');

      const result = await addAlice();

      expect(result).toEqual({
        success: false,
        error: 'EMAIL_EXISTS: A contact with this email address already exists in the system',
      });
      expect(JSON.stringify(result)).not.toMatch(/Benjamin|Muscle/);
    });

    it('redacts when the caller lacks client read permission altogether', async () => {
      createContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner()));
      hasMspPermissionMock.mockResolvedValue(false);

      const result = await addAlice();

      expect(result).toMatchObject({ error: 'EMAIL_EXISTS: A contact with this email address already exists in the system' });
      expect(permitsMock).not.toHaveBeenCalled();
    });

    it('redacts when the visibility check itself fails: an undecidable scope never widens the message', async () => {
      createContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner()));
      permitsMock.mockRejectedValue(new Error('scope unavailable'));

      await expect(addAlice()).resolves.toMatchObject({
        error: 'EMAIL_EXISTS: A contact with this email address already exists in the system',
      });
    });

    it('additional-email owner: says the address is an additional email on the named contact', async () => {
      createContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner({ kind: 'additional' })));

      await expect(addAlice()).resolves.toEqual({
        success: false,
        error: 'EMAIL_EXISTS: This email address is already an additional email address on Benjamin Dixon at Muscle Corp.',
      });
    });

    it('inactive owner: says the owning contact is inactive', async () => {
      createContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner({ isInactive: true })));

      await expect(addAlice()).resolves.toEqual({
        success: false,
        error: 'EMAIL_EXISTS: This email address already belongs to Benjamin Dixon at Muscle Corp, an inactive contact. Reactivate that contact instead.',
      });
    });

    it('owner with no client is named without a client', async () => {
      createContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner({ clientId: null, clientName: null })));

      await expect(addAlice()).resolves.toMatchObject({
        error: 'EMAIL_EXISTS: This email address already belongs to Benjamin Dixon, a contact with no client.',
      });
    });

    it('a raw constraint race stays on main\'s generic EMAIL_EXISTS result (the model converts the common cases to a structured conflict)', async () => {
      createContactMock.mockRejectedValueOnce(additionalEmailUniqueError());

      const result = await addContact({
        full_name: 'Alice Example',
        email: 'alice@example.com',
        additional_email_addresses: [{ email_address: 'ben@muscle.ca', canonical_type: 'work' }],
      });

      expect(result).toEqual({
        success: false,
        error: 'EMAIL_EXISTS: A contact with this email address already exists in the system',
      });
    });

    it('updateContact: a structured conflict from the model reaches the editor as a named action error', async () => {
      getContactByIdMock.mockResolvedValueOnce({ contact_name_id: 'contact-1', email: 'alice@example.com', additional_email_addresses: [] });
      updateContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner()));

      await expect(updateContact({ contact_name_id: 'contact-1', full_name: 'Alice Example' })).resolves.toEqual({
        actionError: 'This email address already belongs to Benjamin Dixon at Muscle Corp.',
      });
    });

    it('updateContact: the pre-check on a changed email names the owner instead of the generic text', async () => {
      resolveOwnershipMock.mockResolvedValueOnce(owner({ clientId: 'client-other' }));
      permitsMock.mockImplementation(async (resource: string) => resource !== 'client');

      await expect(updateContact({ contact_name_id: 'contact-1', full_name: 'Alice Example', email: 'ben@muscle.ca' })).resolves.toEqual({
        actionError: 'A contact with this email address already exists in the system',
      });
      expect(updateContactMock).not.toHaveBeenCalled();
    });

    // QuickAddClient toasts a fixed fallback for anything thrown, and production builds redact thrown
    // server-action messages, so the named owner has to come back as a returned action error.
    it('createClientContact (Create Client dialog): returns the named owner instead of throwing', async () => {
      createContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner({ isInactive: true })));

      await expect(createClientContact({ clientId: 'client-new', fullName: 'Samuel Reyes', email: 'ben@muscle.ca' })).resolves.toEqual({
        actionError: 'This email address already belongs to Benjamin Dixon at Muscle Corp, an inactive contact. Reactivate that contact instead.',
      });
    });

    it('createClientContact: out of scope it throws main\'s generic error and names no one', async () => {
      createContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner()));
      permitsMock.mockImplementation(async (resource: string) => resource !== 'client');

      const error = await createClientContact({ clientId: 'client-new', fullName: 'Alice Example', email: 'ben@muscle.ca' }).catch((e: Error) => e);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('EMAIL_EXISTS: A contact with this email address already exists in the system');
      expect((error as Error).message).not.toMatch(/Benjamin|Muscle/);
    });

    it('updateContact: an email owned by the contact being edited is not a conflict', async () => {
      resolveOwnershipMock.mockResolvedValue(owner({ contactNameId: 'contact-1' }));
      getContactByIdMock.mockResolvedValue({ contact_name_id: 'contact-1', email: 'alice@example.com', additional_email_addresses: [] });
      updateContactMock.mockResolvedValue({ contact_name_id: 'contact-1', email: 'alice@example.com', additional_email_addresses: [] });

      // Later steps (location hydration) are outside this test's doubles; the point is that the pre-check let the save through.
      await updateContact({ contact_name_id: 'contact-1', full_name: 'Alice Example', email: 'alice@example.com' }).catch(() => undefined);

      expect(updateContactMock).toHaveBeenCalledTimes(1);
    });
  });
});
