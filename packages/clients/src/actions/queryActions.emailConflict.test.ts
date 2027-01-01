import { beforeEach, describe, expect, it, vi } from 'vitest';

const permitsMock = vi.fn();
const resolveOwnershipMock = vi.fn();
const getContactByEmailMock = vi.fn();
const createContactMock = vi.fn();
const hasPermissionMock = vi.fn();
let currentUser: Record<string, unknown>;

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} as any }),
  tenantDb: (conn: any) => ({ table: (table: string) => conn(table) }),
  withTransaction: async (_db: unknown, callback: (trx: unknown) => Promise<unknown>) => callback({}),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn(currentUser, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/lib/clientBillingProjection', () => ({
  projectClientForSubject: vi.fn(),
  projectClientsForSubject: vi.fn(),
}));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({ assertRecordCreateAllowed: vi.fn(async () => undefined) }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: vi.fn(async () => ({
    permits: (...args: any[]) => permitsMock(...args),
    narrowing: async () => ({ narrowed: false, apply: (query: any) => query }),
  })),
  // The shared record-read decision, composed from the same permission and scope mocks it consults.
  permitsContactRecordRead: async (_conn: unknown, _tenant: string, user: any, record: { contactNameId: string; clientId: string | null }) => {
    if (user?.user_type === 'client') return false;
    if (!(await hasPermissionMock(user, 'contact', 'read'))) return false;
    if (record.clientId && !(await hasPermissionMock(user, 'client', 'read'))) return false;
    if (record.clientId && !(await permitsMock('client', record.clientId))) return false;
    return Boolean(await permitsMock('contact', record.contactNameId));
  },
}));
vi.mock('@alga-psa/shared/models/contactEmailOwnership', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  resolveContactEmailOwnership: (...args: any[]) => resolveOwnershipMock(...args),
}));
const findOrCreateMock = vi.fn();
vi.mock('@alga-psa/shared/models/contactCreateCommand', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  findOrCreateContactAs: (...args: any[]) => findOrCreateMock(...args),
}));
vi.mock('@alga-psa/shared/models/contactModel', () => ({ ContactModel: {} }));
vi.mock('../lib/authHelpers', () => ({
  hasPermissionAsync: (...args: any[]) => hasPermissionMock(...args),
  hasMspPermission: (...args: any[]) => hasPermissionMock(...args),
  isClientPortalUser: (user: any) => user?.user_type === 'client',
  isMspUser: (user: any) => user?.user_type !== 'client',
}));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrl: vi.fn(),
  getClientLogoUrlsBatch: vi.fn(),
  getContactAvatarUrlsBatch: vi.fn(),
  getEntityImageUrl: vi.fn(),
}));
vi.mock('../lib/contactEvents', () => ({ queueContactCreated: vi.fn() }));

import { EmailOwnershipError } from '@alga-psa/shared/models/contactEmailOwnership';
import { createOrFindContactByEmail } from './queryActions';

const GENERIC = 'EMAIL_EXISTS: This email address is already in use';

const owner = (overrides: Record<string, unknown> = {}) => ({
  kind: 'primary' as const,
  email: 'ben@muscle.ca',
  contactNameId: 'owner-1',
  clientId: 'client-other',
  fullName: 'Benjamin Dixon',
  clientName: 'Muscle Corp',
  isInactive: false,
  ...overrides,
});

const call = () => (createOrFindContactByEmail as any)({ email: 'Ben@Muscle.ca', clientId: 'client-mine' });

// The create command (main's) decides what a caller who may not see the holder is told; this action only adds the
// named wording when the holder is one the caller may read. Anything else is rethrown untouched.
describe('createOrFindContactByEmail: email owned elsewhere', () => {
  beforeEach(() => {
    for (const mock of [permitsMock, resolveOwnershipMock, findOrCreateMock, hasPermissionMock]) mock.mockReset();
    currentUser = { user_id: 'user-1', user_type: 'internal' };
    hasPermissionMock.mockResolvedValue(true);
    permitsMock.mockResolvedValue(true);
  });

  it('names the contact and client for a caller who can read them', async () => {
    findOrCreateMock.mockRejectedValue(new EmailOwnershipError(owner(), GENERIC));

    await expect(call()).resolves.toEqual({ actionError: 'This email address already belongs to Benjamin Dixon at Muscle Corp.' });
  });

  it('describes an additional-email owner as such', async () => {
    findOrCreateMock.mockRejectedValue(new EmailOwnershipError(owner({ kind: 'additional' }), GENERIC));

    await expect(call()).resolves.toEqual({ actionError: 'This email address is already an additional email address on Benjamin Dixon at Muscle Corp.' });
  });

  it('rethrows the command\'s own generic error, byte for byte, when the caller cannot read the owning client', async () => {
    permitsMock.mockImplementation(async (resource: string) => resource !== 'client');
    const original = new EmailOwnershipError(owner(), GENERIC);
    findOrCreateMock.mockRejectedValue(original);

    const error = await call().catch((e: Error) => e);

    expect(error).toBe(original);
    expect(error.message).toBe(GENERIC);
    expect(error.message).not.toMatch(/Benjamin|Muscle/);
  });

  it('a client portal user is never told who owns the address', async () => {
    currentUser = { user_id: 'portal-1', user_type: 'client', clientId: 'client-mine' };
    findOrCreateMock.mockRejectedValue(new EmailOwnershipError(owner(), GENERIC));

    const error = await call().catch((e: Error) => e);

    expect(error.message).toBe(GENERIC);
    expect(permitsMock).not.toHaveBeenCalled();
  });

  it('a contact with no client is not named to a portal user either', async () => {
    currentUser = { user_id: 'portal-1', user_type: 'client', clientId: 'client-mine' };
    findOrCreateMock.mockRejectedValue(new EmailOwnershipError(owner({ clientId: null, clientName: null }), GENERIC));

    await expect(call()).rejects.toThrow(GENERIC);
  });

  it('an undecidable visibility check never widens the message', async () => {
    permitsMock.mockRejectedValue(new Error('scope unavailable'));
    findOrCreateMock.mockRejectedValue(new EmailOwnershipError(owner(), GENERIC));

    await expect(call()).rejects.toThrow(GENERIC);
  });

  it('an owner at the same client is returned by the command, not an error', async () => {
    findOrCreateMock.mockResolvedValue({ isNew: false, contact: { contact_name_id: 'owner-1', client_id: 'client-mine' } });

    await expect(call()).resolves.toMatchObject({ isNew: false, contact: { contact_name_id: 'owner-1' } });
  });
});
