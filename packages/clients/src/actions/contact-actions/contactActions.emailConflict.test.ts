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

vi.mock('../../lib/authHelpers', () => ({
  assertMspPermission: (...args: any[]) => assertMspPermissionMock(...args),
  hasMspPermission: vi.fn(async () => true),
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
import { addContact, updateContact } from './contactActions';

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
    for (const mock of [assertMspPermissionMock, createContactMock, getContactByIdMock, updateContactMock]) {
      mock.mockReset();
    }
    assertMspPermissionMock.mockResolvedValue(undefined);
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
});
