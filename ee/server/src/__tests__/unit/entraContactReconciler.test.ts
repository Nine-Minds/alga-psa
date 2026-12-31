import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';
import type { EntraSyncUser } from '@ee/lib/integrations/entra/sync/types';

const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn();
const findExistingLinkedContactForClientMock = vi.fn();
const findContactMatchesByEmailMock = vi.fn();
const upsertEntraContactLinkActiveMock = vi.fn();
const queueAmbiguousEntraMatchMock = vi.fn();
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
    findExistingLinkedContactForClient: findExistingLinkedContactForClientMock,
    findContactMatchesByEmail: findContactMatchesByEmailMock,
  };
});

vi.mock('@ee/lib/integrations/entra/sync/contactLinkRepository', async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import('@ee/lib/integrations/entra/sync/contactLinkRepository');
  return {
    ...actual,
    upsertEntraContactLinkActive: upsertEntraContactLinkActiveMock,
  };
});

vi.mock('@ee/lib/integrations/entra/reconciliationQueueService', () => ({
  queueAmbiguousEntraMatch: queueAmbiguousEntraMatchMock,
}));

// The create path first asks who owns the email; these cases model an address nobody holds.
vi.mock('@alga-psa/shared/models/contactEmailOwnership', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  resolveContactEmailOwnership: vi.fn(async () => null),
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
  existingContactIsInactive?: boolean;
  existingPhoneRows?: Array<Record<string, unknown>>;
}): KnexHarness {
  const existingLinkedContactId = params?.existingLinkedContactId || null;
  const existingClientContactId = params?.existingClientContactId || null;

  const contactsUpdateMock = vi.fn(async () => 1);
  const contactsFirstMock = vi.fn(async (columns?: string | string[]) => {
    if (Array.isArray(columns) && columns.includes('is_inactive')) {
      return { is_inactive: Boolean(params?.existingContactIsInactive) };
    }
    return existingClientContactId ? { contact_name_id: existingClientContactId } : null;
  });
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
        select: vi.fn(async () => params?.existingPhoneRows ?? ([] as Array<Record<string, unknown>>)),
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

  // Callable like a real Knex instance: the preview reads straight off `knex(table)`.
  const knexMock = Object.assign((table: string) => trxMock(table), {
    fn: { now: vi.fn(() => 'db-now') },
    transaction: vi.fn(async (cb: (trx: typeof trxMock) => Promise<unknown>) => cb(trxMock)),
  });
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
    findExistingLinkedContactForClientMock.mockReset();
    findContactMatchesByEmailMock.mockReset();
    upsertEntraContactLinkActiveMock.mockReset();
    queueAmbiguousEntraMatchMock.mockReset();
    createContactMock.mockReset();
    updateContactMock.mockReset();

    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
    findExistingLinkedContactForClientMock.mockResolvedValue(null);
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

  it('T006: a phone row that differs only in extension is a change in the real run and the preview', async () => {
    const candidate = {
      contactNameId: 'contact-ext',
      clientId: 'client-ext',
      email: 'ext@example.com',
      fullName: 'Ext User',
      isInactive: false,
    };
    const user = buildUser({ email: 'ext@example.com', businessPhones: ['+14165551234;ext=228'] });
    const storedRow = (extension: string | null) => ({
      phone_number: '+14165551234',
      canonical_type: 'work',
      extension,
    });
    const { previewLinkedContactChange, linkExistingMatchedContact } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );

    // Stored row has no extension yet: both paths see a change.
    setupReconcilerKnexHarness({ existingLinkedContactId: 'contact-ext', existingPhoneRows: [storedRow(null)] });
    const changedPreview = await previewLinkedContactChange('tenant-ext', 'client-ext', candidate, user, { phone: true });
    expect(changedPreview.fieldsWouldChange).toBe(true);
    const changedReal = await linkExistingMatchedContact('tenant-ext', 'client-ext', candidate, user, { phone: true });
    expect(changedReal.fieldsUpdated).toBe(true);

    // Stored row already carries the extension: no change anywhere.
    updateContactMock.mockClear();
    setupReconcilerKnexHarness({ existingLinkedContactId: 'contact-ext', existingPhoneRows: [storedRow('228')] });
    const samePreview = await previewLinkedContactChange('tenant-ext', 'client-ext', candidate, user, { phone: true });
    expect(samePreview.fieldsWouldChange).toBe(false);
    const sameReal = await linkExistingMatchedContact('tenant-ext', 'client-ext', candidate, user, { phone: true });
    expect(sameReal.fieldsUpdated).toBe(false);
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
    const makeLinkKey = (tenant: string, clientId: string, entraTenantId: string, entraObjectId: string) =>
      `${tenant}|${clientId}|${entraTenantId}|${entraObjectId}`;

    const contactsUpdateMock = vi.fn(async () => 1);
    // tenantDb scopes the builder before the query adds its own filters, so the
    // tenant arrives through the facade rather than in the where clause below.
    const linkTable: ReturnType<typeof withTenantScope> = withTenantScope({
      where: vi.fn((whereInput: {
        client_id: string;
        entra_tenant_id: string;
        entra_object_id: string;
      }) => ({
        orderBy: vi.fn(() => ({
          first: vi.fn(async () => {
            const key = makeLinkKey(
              String(linkTable.scopedTenant),
              String(whereInput.client_id),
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
      async (_trx: unknown, input: { tenantId: string; clientId: string; contactNameId: string; user: EntraSyncUser }) => {
        linkStore.set(
          makeLinkKey(input.tenantId, input.clientId, input.user.entraTenantId, input.user.entraObjectId),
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

  it('F023: resolves stable Entra identity before email matching on rename and preserves manual fields', async () => {
    const harness = setupReconcilerKnexHarness();
    findExistingLinkedContactForClientMock.mockResolvedValue({
      contactNameId: 'contact-renamed',
      clientId: 'client-a',
      email: 'old@example.com',
      fullName: 'Manual Name',
      isInactive: false,
    });
    // Even if email matching would have returned duplicates, it must not be consulted.
    findContactMatchesByEmailMock.mockResolvedValue([
      { contactNameId: 'other-1', clientId: 'client-a', email: 'new@example.com', fullName: 'Other 1', isInactive: false },
      { contactNameId: 'other-2', clientId: 'client-a', email: 'new@example.com', fullName: 'Other 2', isInactive: false },
    ]);

    const { reconcileEntraUserToContact } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );

    const result = await reconcileEntraUserToContact({
      tenantId: 'tenant-rename',
      clientId: 'client-a',
      managedTenantId: 'managed-a',
      fieldSyncConfig: { email: true, displayName: false, role: false },
      user: buildUser({
        entraObjectId: 'entra-rename',
        email: 'new@example.com',
        userPrincipalName: 'new@example.com',
        displayName: 'Upstream Name',
        jobTitle: 'Upstream Title',
      }),
    });

    expect(result).toMatchObject({
      action: 'linked',
      contactNameId: 'contact-renamed',
    });
    expect(findContactMatchesByEmailMock).not.toHaveBeenCalled();
    expect(createContactMock).not.toHaveBeenCalled();
    expect(queueAmbiguousEntraMatchMock).not.toHaveBeenCalled();
    const updatePatch = harness.contactsUpdateMock.mock.calls[0][0] as Record<string, unknown>;
    expect(updatePatch.email).toBe('new@example.com');
    expect(updatePatch).not.toHaveProperty('full_name');
    expect(updatePatch).not.toHaveProperty('role');
  });

  it('F024: rejects foreign-client matched contacts in linkExistingMatchedContact and previewLinkedContactChange', async () => {
    const { linkExistingMatchedContact, previewLinkedContactChange } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );
    const foreignCandidate = {
      contactNameId: 'contact-b',
      clientId: 'client-b',
      email: 'user@example.com',
      fullName: 'Foreign User',
      isInactive: false,
    };

    await expect(
      linkExistingMatchedContact('tenant-1', 'client-a', foreignCandidate, buildUser())
    ).rejects.toMatchObject({ code: 'CONTACT_CLIENT_MISMATCH' });

    await expect(
      previewLinkedContactChange('tenant-1', 'client-a', foreignCandidate, buildUser())
    ).rejects.toMatchObject({ code: 'CONTACT_CLIENT_MISMATCH' });

    expect(createTenantKnexMock).not.toHaveBeenCalled();
    expect(upsertEntraContactLinkActiveMock).not.toHaveBeenCalled();
  });

  it('does not promote contact_kind to shared_mailbox on inactive unrecovered contacts during same-owner link updates', async () => {
    const inactiveHarness = setupReconcilerKnexHarness({ existingContactIsInactive: true });
    const { linkExistingMatchedContact } = await import(
      '@ee/lib/integrations/entra/sync/contactReconciler'
    );

    await linkExistingMatchedContact(
      'tenant-1',
      'client-a',
      {
        contactNameId: 'contact-inactive-person',
        clientId: 'client-a',
        email: 'shared@example.com',
        fullName: 'Inactive Person',
        isInactive: true,
      },
      buildUser({
        entraObjectId: 'entra-shared-1',
        email: 'shared@example.com',
        accountEnabled: false,
        mailboxKind: 'shared',
      })
    );

    const inactivePatch = inactiveHarness.contactsUpdateMock.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(inactivePatch).not.toHaveProperty('contact_kind');

    const activeHarness = setupReconcilerKnexHarness({ existingContactIsInactive: false });
    await linkExistingMatchedContact(
      'tenant-1',
      'client-a',
      {
        contactNameId: 'contact-active-person',
        clientId: 'client-a',
        email: 'active-shared@example.com',
        fullName: 'Active Person',
        isInactive: false,
      },
      buildUser({
        entraObjectId: 'entra-shared-2',
        email: 'active-shared@example.com',
        accountEnabled: false,
        mailboxKind: 'shared',
      })
    );

    const activePatch = activeHarness.contactsUpdateMock.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(activePatch.contact_kind).toBe('shared_mailbox');
  });
});
