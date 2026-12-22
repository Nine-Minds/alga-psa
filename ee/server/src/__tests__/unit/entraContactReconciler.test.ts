import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';
import type { EntraSyncUser } from '@ee/lib/integrations/entra/sync/types';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();
const findContactMatchesByEmailMock = vi.fn();
const upsertEntraContactLinkActiveMock = vi.fn();
const queueAmbiguousEntraMatchMock = vi.fn();
const queueEntraEmailConflictMock = vi.fn();
const resolveContactEmailOwnershipMock = vi.fn();
const createContactMock = vi.fn();
const updateContactMock = vi.fn();

vi.mock('@/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
}));

vi.mock('@ee/lib/integrations/entra/sync/contactMatcher', async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import('@ee/lib/integrations/entra/sync/contactMatcher');
  return {
    ...actual,
    findContactMatchesByEmail: findContactMatchesByEmailMock,
  };
});

vi.mock('@ee/lib/integrations/entra/sync/contactLinkRepository', () => ({
  upsertEntraContactLinkActive: upsertEntraContactLinkActiveMock,
}));

vi.mock('@ee/lib/integrations/entra/reconciliationQueueService', () => ({
  queueAmbiguousEntraMatch: queueAmbiguousEntraMatchMock,
  queueEntraEmailConflict: queueEntraEmailConflictMock,
}));

// Ownership is a shared read-only resolver with its own suite; here it is the input that decides the branch.
vi.mock('@alga-psa/shared/models/contactEmailOwnership', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  resolveContactEmailOwnership: resolveContactEmailOwnershipMock,
}));

vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: {
    createContact: createContactMock,
    updateContact: updateContactMock,
    // trackContactUpdates reads before/after rows through the model (it hydrates phone_numbers).
    getContactById: vi.fn(async (id: string) => ({ contact_name_id: id, client_id: 'client-1', is_inactive: false })),
  },
}));

type KnexHarness = {
  contactsUpdateMock: ReturnType<typeof vi.fn>;
};

function setupReconcilerKnexHarness(params?: {
  existingLinkedContactId?: string | null;
  existingClientContactId?: string | null;
}): KnexHarness {
  const existingLinkedContactId = params?.existingLinkedContactId || null;
  const existingClientContactId = params?.existingClientContactId || null;

  const contactsUpdateMock = vi.fn(async () => 1);
  const contactsFirstMock = vi.fn(async () =>
    existingClientContactId ? { contact_name_id: existingClientContactId } : null
  );
  const linkedFirstMock = vi.fn(async () =>
    existingLinkedContactId ? { contact_name_id: existingLinkedContactId } : null
  );

  const trxMock = vi.fn((table: string) => {
    if (table === 'entra_contact_links') {
      const chain = {
        orderBy: vi.fn(),
        first: linkedFirstMock,
      };
      chain.orderBy.mockReturnValue(chain);
      return withTenantScope({
        where: vi.fn(() => chain),
      });
    }

    if (table === 'contacts') {
      const chain = {
        andWhereRaw: vi.fn(),
        orderBy: vi.fn(),
        first: contactsFirstMock,
        update: contactsUpdateMock,
      };
      chain.andWhereRaw.mockReturnValue(chain);
      chain.orderBy.mockReturnValue(chain);
      return withTenantScope({
        where: vi.fn(() => chain),
      });
    }

    if (table === 'contact_phone_numbers') {
      // The reconciler compares stored phone rows before deciding a phone
      // change is a real update; no rows means "different", which is what the
      // phone-sync cases here exercise.
      const chain = {
        orderBy: vi.fn(),
        select: vi.fn(async () => [] as Array<Record<string, unknown>>),
      };
      chain.orderBy.mockReturnValue(chain);
      return withTenantScope({
        where: vi.fn(() => chain),
      });
    }

    throw new Error(`Unexpected table ${table}`);
  }) as any;

  trxMock.fn = { now: vi.fn(() => 'db-now') };
  trxMock.raw = vi.fn(() => 'RAW');

  const knexMock = {
    fn: { now: vi.fn(() => 'db-now') },
    transaction: vi.fn(async (cb: (trx: typeof trxMock) => Promise<unknown>) => cb(trxMock)),
  };
  createTenantKnexMock.mockResolvedValue({ knex: knexMock });

  return {
    contactsUpdateMock,
  };
}

function buildUser(overrides: Partial<EntraSyncUser> = {}): EntraSyncUser {
  return {
    entraTenantId: 'entra-tenant',
    entraObjectId: 'entra-object',
    userPrincipalName: 'user@example.com',
    email: 'user@example.com',
    displayName: 'Example User',
    givenName: 'Example',
    surname: 'User',
    accountEnabled: true,
    jobTitle: 'Engineer',
    mobilePhone: null,
    businessPhones: [],
    raw: {},
    ...overrides,
  };
}

describe('reconcileEntraUserToContact', () => {
  beforeEach(() => {
    vi.resetModules();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    findContactMatchesByEmailMock.mockReset();
    upsertEntraContactLinkActiveMock.mockReset();
    queueAmbiguousEntraMatchMock.mockReset();
    queueEntraEmailConflictMock.mockReset();
    resolveContactEmailOwnershipMock.mockReset();
    resolveContactEmailOwnershipMock.mockResolvedValue(null);
    queueEntraEmailConflictMock.mockResolvedValue({ queueItemId: 'queue-conflict', dismissed: false });
    createContactMock.mockReset();
    updateContactMock.mockReset();

    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
    upsertEntraContactLinkActiveMock.mockResolvedValue(undefined);
    queueAmbiguousEntraMatchMock.mockResolvedValue({ queueItemId: 'queue-default' });
    createContactMock.mockResolvedValue({ contact_name_id: 'contact-created' });
    updateContactMock.mockResolvedValue({ contact_name_id: 'contact-created' });
  });

  it('T095: exact email match links existing contact and does not create duplicate contact', async () => {
    const harness = setupReconcilerKnexHarness();
    findContactMatchesByEmailMock.mockResolvedValue([
      {
        contactNameId: 'contact-95',
        clientId: 'client-95',
        email: 'user95@example.com',
        fullName: 'User 95',
        isInactive: false,
      },
    ]);

    const { reconcileEntraUserToContact } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );
    const result = await reconcileEntraUserToContact({
      tenantId: 'tenant-95',
      clientId: 'client-95',
      managedTenantId: 'managed-95',
      user: buildUser({
        entraObjectId: 'entra-95',
        userPrincipalName: 'user95@example.com',
        email: 'user95@example.com',
      }),
    });

    expect(result).toMatchObject({
      action: 'linked',
      contactNameId: 'contact-95',
      linkIdentity: {
        entraTenantId: 'entra-tenant',
        entraObjectId: 'entra-95',
      },
    });
    expect(createContactMock).not.toHaveBeenCalled();
    expect(upsertEntraContactLinkActiveMock).toHaveBeenCalled();
    expect(harness.contactsUpdateMock).toHaveBeenCalled();
  });

  it('T096: when no match exists, creates a new contact under mapped client', async () => {
    setupReconcilerKnexHarness();
    findContactMatchesByEmailMock.mockResolvedValue([]);
    createContactMock.mockResolvedValue({ contact_name_id: 'contact-96' });

    const { reconcileEntraUserToContact } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );
    const result = await reconcileEntraUserToContact({
      tenantId: 'tenant-96',
      clientId: 'client-96',
      managedTenantId: 'managed-96',
      user: buildUser({
        entraObjectId: 'entra-96',
        userPrincipalName: 'user96@example.com',
        email: 'user96@example.com',
        mobilePhone: '+1-555-9600',
        businessPhones: ['+1-555-9601'],
      }),
    });

    expect(result).toMatchObject({
      action: 'created',
      contactNameId: 'contact-96',
    });
    expect(createContactMock).toHaveBeenCalledWith(
      expect.objectContaining({
        client_id: 'client-96',
        email: 'user96@example.com',
        phone_numbers: [
          {
            phone_number: '+1-555-9601',
            canonical_type: 'work',
            is_default: true,
            display_order: 0,
          },
          {
            phone_number: '+1-555-9600',
            canonical_type: 'mobile',
            is_default: false,
            display_order: 1,
          },
        ],
      }),
      'tenant-96',
      expect.anything()
    );
  });

  it('updates linked contacts through ContactModel when phone sync is enabled', async () => {
    setupReconcilerKnexHarness();
    findContactMatchesByEmailMock.mockResolvedValue([
      {
        contactNameId: 'contact-phone-sync',
        clientId: 'client-phone-sync',
        email: 'user-sync@example.com',
        fullName: 'User Sync',
        isInactive: false,
      },
    ]);

    const { reconcileEntraUserToContact } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );

    await reconcileEntraUserToContact({
      tenantId: 'tenant-phone-sync',
      clientId: 'client-phone-sync',
      managedTenantId: 'managed-phone-sync',
      user: buildUser({
        entraObjectId: 'entra-phone-sync',
        userPrincipalName: 'user-sync@example.com',
        email: 'user-sync@example.com',
        mobilePhone: '+1-555-0400',
        businessPhones: ['+1-555-0401'],
      }),
      fieldSyncConfig: {
        phone: true,
      },
    });

    expect(updateContactMock).toHaveBeenCalledWith(
      'contact-phone-sync',
      {
        phone_numbers: [
          {
            phone_number: '+1-555-0401',
            canonical_type: 'work',
            is_default: true,
            display_order: 0,
          },
          {
            phone_number: '+1-555-0400',
            canonical_type: 'mobile',
            is_default: false,
            display_order: 1,
          },
        ],
      },
      'tenant-phone-sync',
      expect.anything()
    );
  });

  it('T097: multiple plausible matches queue an ambiguous reconciliation item', async () => {
    setupReconcilerKnexHarness();
    findContactMatchesByEmailMock.mockResolvedValue([
      {
        contactNameId: 'contact-97a',
        clientId: 'client-97',
        email: 'user97@example.com',
        fullName: 'User 97 A',
        isInactive: false,
      },
      {
        contactNameId: 'contact-97b',
        clientId: 'client-97',
        email: 'user97@example.com',
        fullName: 'User 97 B',
        isInactive: false,
      },
    ]);
    queueAmbiguousEntraMatchMock.mockResolvedValue({ queueItemId: 'queue-97' });

    const { reconcileEntraUserToContact } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );
    const result = await reconcileEntraUserToContact({
      tenantId: 'tenant-97',
      clientId: 'client-97',
      managedTenantId: 'managed-97',
      user: buildUser({
        entraObjectId: 'entra-97',
        userPrincipalName: 'user97@example.com',
        email: 'user97@example.com',
      }),
    });

    expect(result).toEqual({
      action: 'ambiguous',
      queueItemId: 'queue-97',
    });
    expect(queueAmbiguousEntraMatchMock).toHaveBeenCalled();
    expect(createContactMock).not.toHaveBeenCalled();
  });

  it('T099: linking and create paths persist Entra identity metadata on contacts', async () => {
    const harness = setupReconcilerKnexHarness();
    findContactMatchesByEmailMock.mockResolvedValue([
      {
        contactNameId: 'contact-99',
        clientId: 'client-99',
        email: 'user99@example.com',
        fullName: 'User 99',
        isInactive: false,
      },
    ]);

    const { reconcileEntraUserToContact } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );
    await reconcileEntraUserToContact({
      tenantId: 'tenant-99',
      clientId: 'client-99',
      managedTenantId: 'managed-99',
      user: buildUser({
        entraObjectId: 'entra-99',
        userPrincipalName: 'user99@example.com',
        email: 'user99@example.com',
      }),
    });

    expect(harness.contactsUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        entra_object_id: 'entra-99',
        entra_sync_source: 'entra_sync',
        entra_user_principal_name: 'user99@example.com',
        entra_account_enabled: true,
      })
    );
  });

  it('T106: every processed contact refreshes last_entra_sync_at in linked and created paths', async () => {
    const linkedHarness = setupReconcilerKnexHarness();
    findContactMatchesByEmailMock.mockResolvedValueOnce([
      {
        contactNameId: 'contact-106-linked',
        clientId: 'client-106',
        email: 'user106@example.com',
        fullName: 'User 106 Linked',
        isInactive: false,
      },
    ]);

    const { reconcileEntraUserToContact } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );
    await reconcileEntraUserToContact({
      tenantId: 'tenant-106',
      clientId: 'client-106',
      managedTenantId: 'managed-106',
      user: buildUser({
        entraObjectId: 'entra-106-linked',
        userPrincipalName: 'user106@example.com',
        email: 'user106@example.com',
      }),
    });

    const createdHarness = setupReconcilerKnexHarness();
    findContactMatchesByEmailMock.mockResolvedValueOnce([]);
    createContactMock.mockResolvedValueOnce({ contact_name_id: 'contact-106-created' });
    await reconcileEntraUserToContact({
      tenantId: 'tenant-106',
      clientId: 'client-106',
      managedTenantId: 'managed-106',
      user: buildUser({
        entraObjectId: 'entra-106-created',
        userPrincipalName: 'new106@example.com',
        email: 'new106@example.com',
      }),
    });

    expect(linkedHarness.contactsUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        last_entra_sync_at: 'db-now',
      })
    );
    expect(createdHarness.contactsUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        last_entra_sync_at: 'db-now',
      })
    );
  });

  it('T114: retrying same Entra identity avoids duplicate contact creation and links existing contact', async () => {
    const linkStore = new Map<string, string>();
    const makeLinkKey = (tenant: string, entraTenantId: string, entraObjectId: string) =>
      `${tenant}|${entraTenantId}|${entraObjectId}`;

    const contactsUpdateMock = vi.fn(async () => 1);
    // tenantDb scopes the builder before the query adds its own filters, so the
    // tenant arrives through the facade rather than in the where clause below.
    const linkTable: ReturnType<typeof withTenantScope> = withTenantScope({
      where: vi.fn((whereInput: {
        entra_tenant_id: string;
        entra_object_id: string;
      }) => ({
        orderBy: vi.fn(() => ({
          first: vi.fn(async () => {
            const key = makeLinkKey(
              String(linkTable.scopedTenant),
              String(whereInput.entra_tenant_id),
              String(whereInput.entra_object_id)
            );
            const contactId = linkStore.get(key);
            return contactId ? { contact_name_id: contactId } : null;
          }),
        })),
      })),
    });

    const trxMock = vi.fn((table: string) => {
      if (table === 'entra_contact_links') {
        return linkTable;
      }

      if (table === 'contacts') {
        return withTenantScope({
          where: vi.fn(() => ({
            andWhereRaw: vi.fn(() => ({
              orderBy: vi.fn(() => ({
                first: vi.fn(async () => null),
              })),
            })),
            // The linked contact's client: the retry is at the same client, so the link is in scope.
            first: vi.fn(async () => ({ client_id: 'client-114' })),
            update: contactsUpdateMock,
          })),
        });
      }

      throw new Error(`Unexpected table ${table}`);
    }) as any;
    trxMock.fn = { now: vi.fn(() => 'db-now') };
    trxMock.raw = vi.fn(() => 'RAW');

    createTenantKnexMock.mockResolvedValue({
      knex: {
        fn: { now: vi.fn(() => 'db-now') },
        transaction: vi.fn(async (cb: (trx: typeof trxMock) => Promise<unknown>) => cb(trxMock)),
      },
    });

    upsertEntraContactLinkActiveMock.mockImplementation(
      async (_trx: unknown, input: { tenantId: string; contactNameId: string; user: EntraSyncUser }) => {
        linkStore.set(
          makeLinkKey(input.tenantId, input.user.entraTenantId, input.user.entraObjectId),
          input.contactNameId
        );
      }
    );
    createContactMock.mockResolvedValueOnce({ contact_name_id: 'contact-114' });

    const { createContactForEntraUser } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );

    const first = await createContactForEntraUser(
      'tenant-114',
      'client-114',
      buildUser({
        entraTenantId: 'entra-tenant-114',
        entraObjectId: 'entra-object-114',
        userPrincipalName: 'retry114@example.com',
        email: 'retry114@example.com',
      })
    );
    const second = await createContactForEntraUser(
      'tenant-114',
      'client-114',
      buildUser({
        entraTenantId: 'entra-tenant-114',
        entraObjectId: 'entra-object-114',
        userPrincipalName: 'retry114@example.com',
        email: 'retry114@example.com',
      })
    );

    expect(createContactMock).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({
      action: 'created',
      contactNameId: 'contact-114',
    });
    expect(second).toMatchObject({
      action: 'linked',
      contactNameId: 'contact-114',
    });
    expect(contactsUpdateMock).toHaveBeenCalled();
  });

  it('an inactive contact matched by email at the same client is linked and reactivated', async () => {
    const harness = setupReconcilerKnexHarness();
    findContactMatchesByEmailMock.mockResolvedValue([
      {
        contactNameId: 'contact-inactive',
        clientId: 'client-1',
        email: 'user@example.com',
        fullName: 'Inactive User',
        isInactive: true,
      },
    ]);

    const { reconcileEntraUserToContact } = await import('@ee/lib/integrations/entra/sync/contactReconciler');
    const result = await reconcileEntraUserToContact({
      tenantId: 'tenant-1',
      clientId: 'client-1',
      managedTenantId: 'managed-1',
      user: buildUser(),
    });

    expect(result).toMatchObject({ action: 'linked', contactNameId: 'contact-inactive', recovered: true });
    expect(harness.contactsUpdateMock).toHaveBeenCalledWith(expect.objectContaining({ is_inactive: false }));
    expect(createContactMock).not.toHaveBeenCalled();
    expect(queueEntraEmailConflictMock).not.toHaveBeenCalled();
  });

  describe('email ownership (createContactForEntraUser)', () => {
    const owner = (overrides: Record<string, unknown> = {}) => ({
      kind: 'primary',
      email: 'ben@muscle.ca',
      contactNameId: 'owner-contact',
      clientId: 'other-client',
      fullName: 'Benjamin Dixon',
      clientName: 'Muscle Corp',
      isInactive: false,
      ...overrides,
    });

    it('an owner at another client queues a review item and returns conflict without creating or linking', async () => {
      const harness = setupReconcilerKnexHarness();
      resolveContactEmailOwnershipMock.mockResolvedValue(owner());

      const { createContactForEntraUser } = await import('@ee/lib/integrations/entra/sync/contactReconciler');
      const user = buildUser({ email: 'ben@muscle.ca', userPrincipalName: 'ben@muscle.ca' });
      const result = await createContactForEntraUser('tenant-1', 'client-1', user, 'managed-1');

      expect(result).toEqual({
        action: 'conflict',
        queueItemId: 'queue-conflict',
        owner: expect.objectContaining({
          contactNameId: 'owner-contact',
          fullName: 'Benjamin Dixon',
          clientId: 'other-client',
          clientName: 'Muscle Corp',
          email: 'ben@muscle.ca',
        }),
        dismissed: false,
      });
      expect(queueEntraEmailConflictMock).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        managedTenantId: 'managed-1',
        clientId: 'client-1',
        user,
        owner: expect.objectContaining({ contactNameId: 'owner-contact' }),
      });
      expect(createContactMock).not.toHaveBeenCalled();
      expect(upsertEntraContactLinkActiveMock).not.toHaveBeenCalled();
      expect(harness.contactsUpdateMock).not.toHaveBeenCalled();
    });

    it('an owner with no client is also a conflict, never auto-linked', async () => {
      setupReconcilerKnexHarness();
      resolveContactEmailOwnershipMock.mockResolvedValue(owner({ clientId: null, clientName: null }));

      const { createContactForEntraUser } = await import('@ee/lib/integrations/entra/sync/contactReconciler');
      const result = await createContactForEntraUser('tenant-1', 'client-1', buildUser());

      expect(result.action).toBe('conflict');
      expect(queueEntraEmailConflictMock).toHaveBeenCalledTimes(1);
      expect(upsertEntraContactLinkActiveMock).not.toHaveBeenCalled();
    });

    it('an additional email on a contact at the same client links that contact', async () => {
      setupReconcilerKnexHarness();
      resolveContactEmailOwnershipMock.mockResolvedValue(owner({ kind: 'additional', clientId: 'client-1' }));

      const { createContactForEntraUser } = await import('@ee/lib/integrations/entra/sync/contactReconciler');
      const result = await createContactForEntraUser('tenant-1', 'client-1', buildUser());

      expect(result).toMatchObject({ action: 'linked', contactNameId: 'owner-contact' });
      expect(createContactMock).not.toHaveBeenCalled();
      expect(queueEntraEmailConflictMock).not.toHaveBeenCalled();
      expect(upsertEntraContactLinkActiveMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ contactNameId: 'owner-contact', clientId: 'client-1' })
      );
    });

    it('an inactive contact at the same client is linked and reactivated', async () => {
      const harness = setupReconcilerKnexHarness();
      resolveContactEmailOwnershipMock.mockResolvedValue(owner({ clientId: 'client-1', isInactive: true }));

      const { createContactForEntraUser } = await import('@ee/lib/integrations/entra/sync/contactReconciler');
      const result = await createContactForEntraUser('tenant-1', 'client-1', buildUser());

      expect(result).toMatchObject({ action: 'linked', contactNameId: 'owner-contact', recovered: true });
      expect(harness.contactsUpdateMock).toHaveBeenCalledWith(expect.objectContaining({ is_inactive: false }));
      expect(queueEntraEmailConflictMock).not.toHaveBeenCalled();
    });

    it('a race that hands the address to another client after the check still returns conflict, never EMAIL_EXISTS', async () => {
      setupReconcilerKnexHarness();
      const { EmailOwnershipError } = await import('@alga-psa/shared/models/contactEmailOwnership');
      createContactMock.mockRejectedValueOnce(new EmailOwnershipError(owner() as any));

      const { createContactForEntraUser } = await import('@ee/lib/integrations/entra/sync/contactReconciler');
      const result = await createContactForEntraUser('tenant-1', 'client-1', buildUser());

      expect(result.action).toBe('conflict');
      expect(queueEntraEmailConflictMock).toHaveBeenCalledTimes(1);
    });
  });
});
