import { beforeEach, describe, expect, it, vi } from 'vitest';

// The REST contact API names an email's owner in its 409 only to a caller that may read that contact and its client:
// contact read, client read when the owner has a client, and bundle scope over both (permitsContactRecordRead, real here).
// Permissions and scope are the two collaborators faked below; the decision itself is not.

const hasPermissionMock = vi.fn();
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: (...args: unknown[]) => hasPermissionMock(...args) }));

const scopePermitsMock = vi.fn();
vi.mock('@alga-psa/authorization/clientScopeAuthorization', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  createClientScopeContext: async () => ({
    narrowing: async () => ({ narrowed: false, apply: (query: unknown) => query }),
    permits: (...args: unknown[]) => scopePermitsMock(...args),
  }),
}));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  assertRecordCreateAllowed: async () => undefined,
}));

// An update locks and authorizes the contact first; that gate has its own database suites.
vi.mock('@alga-psa/authorization/recordMutationAuthorization', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  authorizeRecordMutation: async () => ({ client_id: null }),
}));

const createContactMock = vi.fn();
// The create command (main's) owns the permission checks and the holder lookup; this service only decides, from
// the caller's read scope, whether the 409 may name the holder. Everything else is main's own generic result.
vi.mock('@alga-psa/shared/models/contactCreateCommand', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  createContactAs: (...args: any[]) => createContactMock(...args),
}));
const updateContactMock = vi.fn();
const getContactByIdMock = vi.fn();
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return {
    ...actual,
    withTransaction: async (_knex: unknown, callback: (trx: any) => Promise<any>) => callback({ transactionId: 'trx-1' }),
  };
});
vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: {
    createContact: (...args: any[]) => createContactMock(...args),
    updateContact: (...args: any[]) => updateContactMock(...args),
    getContactById: (...args: any[]) => getContactByIdMock(...args),
    hydrateContactsWithPhoneNumbers: vi.fn(),
  },
  clearContactLinksBeforeDelete: vi.fn(),
}));
vi.mock('@alga-psa/shared/models/contactLocation', () => ({
  getContactLocationsForContacts: vi.fn(async () => new Map()),
}));
vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
}));

const OWNER = {
  kind: 'primary' as const,
  email: 'benjamin.dixon@muscle.ca',
  contactNameId: '44100000-0000-4000-8000-0000000000a1',
  clientId: '44100000-0000-4000-8000-0000000000c2',
  fullName: 'Benjamin Dixon',
  clientName: 'Harbourfront Physio',
  isInactive: false,
};
const GENERIC = 'This email address is already in use';
const NAMED = 'This email address already belongs to Benjamin Dixon at Harbourfront Physio.';

const fullReader = {
  userId: 'api-user-1',
  tenant: 'tenant-1',
  apiKeyId: 'key-1',
  user: { user_id: 'api-user-1', tenant: 'tenant-1', user_type: 'internal' },
};

async function setup() {
  const { ContactService } = await import('../../../lib/api/services/ContactService');
  const { EmailOwnershipError } = await import('@alga-psa/shared/models/contactEmailOwnership');
  const service = new ContactService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
  const conflict = new EmailOwnershipError(OWNER);
  createContactMock.mockRejectedValue(conflict);
  updateContactMock.mockRejectedValue(conflict);
  getContactByIdMock.mockResolvedValue({ contact_name_id: 'contact-being-edited', client_id: null });
  return service;
}

type Call = 'create' | 'update';
async function conflictMessage(service: any, call: Call, context: any): Promise<{ status: number; message: string }> {
  const attempt =
    call === 'create'
      ? service.create({ full_name: 'New Person', email: OWNER.email, client_id: null }, context)
      : service.update('contact-being-edited', { email: OWNER.email }, context);
  try {
    await attempt;
  } catch (error: any) {
    return { status: error.statusCode, message: error.message };
  }
  throw new Error('expected a conflict');
}

describe.each<Call>(['create', 'update'])('REST contact %s: who an email-ownership 409 names', (call) => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasPermissionMock.mockResolvedValue(true);
    scopePermitsMock.mockResolvedValue(true);
  });

  it('names the owner and client to a caller with contact read, client read and scope over both', async () => {
    const service = await setup();
    const result = await conflictMessage(service, call, fullReader);
    expect(result).toEqual({ status: 409, message: NAMED });
    expect(hasPermissionMock).toHaveBeenCalledWith(expect.objectContaining({ user_id: 'api-user-1' }), 'contact', 'read', expect.anything());
    expect(hasPermissionMock).toHaveBeenCalledWith(expect.objectContaining({ user_id: 'api-user-1' }), 'client', 'read', expect.anything());
    expect(scopePermitsMock).toHaveBeenCalledWith('client', OWNER.clientId);
    expect(scopePermitsMock).toHaveBeenCalledWith('contact', OWNER.contactNameId);
  });

  it('redacts for a caller without client read, even with full scope', async () => {
    const service = await setup();
    hasPermissionMock.mockImplementation(async (_u: unknown, resource: string) => resource !== 'client');
    const result = await conflictMessage(service, call, fullReader);
    expect(result).toEqual({ status: 409, message: GENERIC });
    expect(result.message).not.toContain('Benjamin');
    expect(result.message).not.toContain('Harbourfront');
  });

  it('redacts for a caller without contact read', async () => {
    const service = await setup();
    hasPermissionMock.mockImplementation(async (_u: unknown, resource: string) => resource !== 'contact');
    const result = await conflictMessage(service, call, fullReader);
    expect(result).toEqual({ status: 409, message: GENERIC });
  });

  it('redacts when the bundle scope excludes the owning client', async () => {
    const service = await setup();
    scopePermitsMock.mockImplementation(async (resource: string) => resource !== 'client');
    expect(await conflictMessage(service, call, fullReader)).toEqual({ status: 409, message: GENERIC });
  });

  it('redacts when the subject cannot be decided (ids only and the user lookup fails)', async () => {
    const service = await setup();
    const idsOnly = { userId: 'api-user-1', tenant: 'tenant-1', apiKeyId: 'key-1' };
    expect(await conflictMessage(service, call, idsOnly)).toEqual({ status: 409, message: GENERIC });
    expect(hasPermissionMock).not.toHaveBeenCalled();
  });

  it('redacts when the permission lookup itself fails', async () => {
    const service = await setup();
    hasPermissionMock.mockRejectedValue(new Error('db down'));
    expect(await conflictMessage(service, call, fullReader)).toEqual({ status: 409, message: GENERIC });
  });
});
