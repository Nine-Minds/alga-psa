import { beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnexMock = vi.fn();
const getContactByEmailMock = vi.fn();
const createContactMock = vi.fn();
const findOrCreateContactAsMock = vi.fn();
const createDefaultTaxSettingsMock = vi.fn();
const publishWorkflowEventMock = vi.fn();

const clientFirstMock = vi.fn();
const clientWhereMock = vi.fn(() => ({
  first: clientFirstMock,
}));
const clientSelectMock = vi.fn(() => ({
  where: clientWhereMock,
}));
const trxMock = vi.fn((table: string) => {
  if (table === 'clients') {
    return {
      select: clientSelectMock,
    };
  }

  throw new Error(`Unexpected table lookup in test: ${table}`);
});

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  withTransaction: async (knex: any, callback: any) => callback(knex),
  // The mock-knex builder applies tenant scoping implicitly via its table
  // resolver and expects the production chain (`.select().where().first()`),
  // so delegate straight to the connection without a leading `.where({tenant})`.
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
  }),
}));

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    narrowing: async () => ({ narrowed: false, apply: (query: unknown) => query }),
    permits: async () => true,
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => async (...args: any[]) => fn({ user_id: 'user-1' }, { tenant: 'tenant-123' }, ...args),
}));

const hasPermissionMock = vi.fn(async (..._args: unknown[]) => true);

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hasPermissionMock,
}));

vi.mock('@alga-psa/shared/models/contactCreateCommand', () => ({
  findOrCreateContactAs: findOrCreateContactAsMock,
  isContactEmailInUseError: (e: any) => e instanceof Error && (e as any).code === 'CONTACT_EMAIL_IN_USE',
}));

vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: {
    getContactByEmail: getContactByEmailMock,
    createContact: createContactMock,
  },
}));

vi.mock('@alga-psa/shared/billingClients', () => ({
  createDefaultTaxSettings: createDefaultTaxSettingsMock,
}));

vi.mock('@alga-psa/shared/workflow/streams/domainEventBuilders/clientEventBuilders', () => ({
  buildClientCreatedPayload: vi.fn(() => ({})),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: publishWorkflowEventMock,
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

describe('integration contact email lookup helpers', () => {
  beforeEach(() => {
    vi.resetModules();
    createTenantKnexMock.mockReset();
    getContactByEmailMock.mockReset();
    createContactMock.mockReset();
    findOrCreateContactAsMock.mockReset();
    createDefaultTaxSettingsMock.mockReset();
    publishWorkflowEventMock.mockReset();
    clientFirstMock.mockReset();
    clientWhereMock.mockClear();
    clientSelectMock.mockClear();
    trxMock.mockClear();

    hasPermissionMock.mockReset();
    hasPermissionMock.mockResolvedValue(true);

    createTenantKnexMock.mockResolvedValue({ knex: trxMock });
    clientFirstMock.mockResolvedValue({ client_name: 'Acme Corp' });
  });

  it('findIntegrationContactByEmailAddress and its email-action wrapper refuse callers without contact:read', async () => {
    hasPermissionMock.mockResolvedValue(false);

    const { findIntegrationContactByEmailAddress } = await import('./clientLookupActions');
    await expect(findIntegrationContactByEmailAddress('ada@example.com')).rejects.toThrow('Permission denied: Cannot read contacts');

    const { findContactByEmail } = await import('./email-actions/emailActions');
    await expect(findContactByEmail('ada@example.com')).rejects.toThrow('Permission denied: Cannot read contacts');

    expect(hasPermissionMock).toHaveBeenCalledWith(expect.anything(), 'contact', 'read');
    expect(getContactByEmailMock).not.toHaveBeenCalled();
  });

  it('T043: findIntegrationContactByEmailAddress resolves a contact through an additional email row', async () => {
    getContactByEmailMock.mockResolvedValue({
      contact_name_id: 'contact-1',
      full_name: 'Ada Lovelace',
      email: 'ada@example.com',
      client_id: 'client-1',
      role: 'Engineer',
      default_phone_number: '555-0100',
      phone_numbers: [{ is_default: true, phone_number: '555-0100' }],
      additional_email_addresses: [
        {
          contact_additional_email_address_id: 'additional-1',
          email_address: 'ada.personal@example.com',
          display_order: 0,
        },
      ],
    });

    const { findIntegrationContactByEmailAddress } = await import('./clientLookupActions');
    const contact = await findIntegrationContactByEmailAddress('Ada.Personal@Example.com');

    expect(getContactByEmailMock).toHaveBeenCalledWith(
      'Ada.Personal@Example.com',
      'tenant-123',
      trxMock,
    );
    expect(contact).toMatchObject({
      contact_name_id: 'contact-1',
      email: 'ada@example.com',
      client_name: 'Acme Corp',
    });
  });

  it('create-or-find goes through the shared create command and returns its result unchanged', async () => {
    const found = {
      contact: { contact_name_id: 'contact-1', email: 'ada@example.com', client_id: 'client-1', client_name: 'Acme Corp' },
      isNew: false,
    };
    findOrCreateContactAsMock.mockResolvedValue(found);

    const { createOrFindIntegrationContactByEmail } = await import('./clientLookupActions');
    const result = await createOrFindIntegrationContactByEmail({
      email: 'Ada.Personal@Example.com',
      clientId: 'client-1',
      phone: ' 555-0100 ',
      title: 'Engineer',
    });

    expect(result).toBe(found);
    expect(findOrCreateContactAsMock).toHaveBeenCalledTimes(1);
    const [, params] = findOrCreateContactAsMock.mock.calls[0] as any[];
    expect(params.tenant).toBe('tenant-123');
    expect(params.actor).toMatchObject({ user_id: 'user-1' });
    expect(params.authorizeActor).toBeUndefined();
    expect(params.input).toEqual({
      full_name: 'Ada Personal',
      email: 'ada.personal@example.com',
      client_id: 'client-1',
      phone_numbers: [{ phone_number: '555-0100', canonical_type: 'work', is_default: true, display_order: 0 }],
      role: 'Engineer',
      is_inactive: false,
    });
    expect(createContactMock).not.toHaveBeenCalled();
  });

  it.each([
    ['named client', new Error('EMAIL_EXISTS: This email is already associated with Acme Corp'), {
      actionError: 'This email is already associated with Acme Corp',
      messageKey: 'msp/integrations:errors.clientLookup.emailOnAnotherClientNamed',
      messageParams: { clientName: 'Acme Corp' },
    }],
    ['no client row name', new Error('EMAIL_EXISTS: This email is already associated with another client'), {
      actionError: 'This email is already associated with another client',
      messageKey: 'msp/integrations:errors.clientLookup.emailOnAnotherClient',
    }],
    ['no client assignment', new Error('EMAIL_EXISTS: A contact with this email address already exists in the system without a client assignment'), {
      actionError: 'A contact with this email address already exists in the system without a client assignment',
      messageKey: 'msp/integrations:errors.clientLookup.contactWithoutClient',
    }],
    ['generic in-use', Object.assign(new Error('EMAIL_EXISTS: This email address is already in use'), { code: 'CONTACT_EMAIL_IN_USE' }), {
      actionError: 'This email is already associated with another client',
      messageKey: 'msp/integrations:errors.clientLookup.emailOnAnotherClient',
    }],
    ['rbac denial', new Error('Permission denied: Cannot create contacts'), {
      actionError: 'You do not have permission to create contacts for this client',
      messageKey: 'msp/integrations:errors.clientLookup.permissionDenied',
    }],
    ['scope denial', new Error('Permission denied: Cannot create contact'), {
      actionError: 'You do not have permission to create contacts for this client',
      messageKey: 'msp/integrations:errors.clientLookup.permissionDenied',
    }],
  ])('maps the command refusal (%s) to a user-safe action error', async (_label, error, expected) => {
    findOrCreateContactAsMock.mockRejectedValue(error);

    const { createOrFindIntegrationContactByEmail } = await import('./clientLookupActions');
    const result = await createOrFindIntegrationContactByEmail({ email: 'ada@example.com', clientId: 'client-1' });

    expect(result).toEqual(expected);
    expect(createContactMock).not.toHaveBeenCalled();
  });

  it('rethrows an unrelated command error unchanged', async () => {
    const boom = new Error('connection reset');
    findOrCreateContactAsMock.mockRejectedValue(boom);

    const { createOrFindIntegrationContactByEmail } = await import('./clientLookupActions');
    await expect(createOrFindIntegrationContactByEmail({ email: 'ada@example.com', clientId: 'client-1' })).rejects.toBe(boom);
  });

  it('createOrFindContact passes a command refusal through', async () => {
    findOrCreateContactAsMock.mockRejectedValue(new Error('Permission denied: Cannot create contacts'));

    const { createOrFindContact } = await import('./email-actions/emailActions');
    const result = await createOrFindContact({ email: 'ada@example.com', client_id: 'client-1' } as any);

    expect(result).toMatchObject({ messageKey: 'msp/integrations:errors.clientLookup.permissionDenied' });
  });

  it('integration email actions inherit additional-email lookup support through the client lookup helper', async () => {
    getContactByEmailMock.mockResolvedValue({
      contact_name_id: 'contact-1',
      full_name: 'Ada Lovelace',
      email: 'ada@example.com',
      client_id: 'client-1',
      role: 'Engineer',
      default_phone_number: '555-0100',
      phone_numbers: [{ is_default: true, phone_number: '555-0100' }],
      additional_email_addresses: [
        {
          contact_additional_email_address_id: 'additional-1',
          email_address: 'ada.personal@example.com',
          display_order: 0,
        },
      ],
    });

    const { findContactByEmail } = await import('./email-actions/emailActions');
    const result = await findContactByEmail('ada.personal@example.com');

    expect(result).toMatchObject({
      contact_id: 'contact-1',
      email: 'ada@example.com',
      client_name: 'Acme Corp',
      phone: '555-0100',
    });
  });
});
