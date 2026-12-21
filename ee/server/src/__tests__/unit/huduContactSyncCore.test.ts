/**
 * syncHuduClientContactsCore — the Hudu People-asset ↔ contact two-way sync.
 *
 * The Hudu client, the mapping persistence and ContactModel are faked; the
 * direction logic, the Entra-won gate, echo suppression, newest-wins and the
 * stale rule are REAL. Those four are the whole reason a two-way sync can be
 * trusted, so each has its own test.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HuduContactSyncConfig } from '@ee/lib/integrations/hudu/contactSyncCore';
import type {
  HuduContactSyncSettings,
  HuduSyncDirection,
} from '@ee/lib/integrations/hudu/contactFieldMap';

const TENANT = 'tenant-hudu-contacts';
const ACTOR = 'actor-user';
const CLIENT = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const HUDU_COMPANY = '1';
const LAYOUT = 21;

const FIELD_MAP = {
  email: 'Email Address',
  phone: 'Cell Phone Number',
  role: 'Title',
  notes: 'Notes',
};

const createTenantKnexMock = vi.fn();
const resolveHuduCompanyIdForClientMock = vi.fn();
const getAssetsMock = vi.fn();
const getAssetLayoutMock = vi.fn();
const createAssetMock = vi.fn();
const updateAssetMock = vi.fn();
const archiveAssetMock = vi.fn();
const getHuduContactMappingRowsMock = vi.fn();
const setHuduContactMappingRowMock = vi.fn();
const updateMetadataMock = vi.fn();
const realignRealmMock = vi.fn();
const createContactMock = vi.fn();
const updateContactMock = vi.fn();
const getContactByIdMock = vi.fn();
/** Real signature, so the field keys the sync announces can be asserted. */
const trackContactUpdatesMock = vi.fn(
  async (
    _trx: unknown,
    _tenant: string,
    _ids: string[],
    _keys: string[],
    mutate: () => Promise<unknown>
  ) => mutate()
);

/** Rows the faked knex serves, keyed by table. */
let contactRows: Array<Record<string, unknown>> = [];
let phoneRows: Array<Record<string, unknown>> = [];
let entraLinkRows: Array<Record<string, unknown>> = [];
/** Only read to name the client holding a clashing contact email. */
let clientRows: Array<Record<string, unknown>> = [];

function queryBuilder(table: string) {
  const state: { ids?: string[]; filter: Record<string, unknown> } = { filter: {} };
  const qb: Record<string, any> = {};
  const rowsFor = () => {
    if (table === 'contacts') {
      return contactRows.filter((row) =>
        Object.entries(state.filter).every(([key, value]) => row[key] === value)
      );
    }
    if (table === 'contact_phone_numbers') {
      return phoneRows.filter((row) => !state.ids || state.ids.includes(String(row.contact_name_id)));
    }
    if (table === 'clients') {
      return clientRows.filter((row) =>
        Object.entries(state.filter).every(([key, value]) => row[key] === value)
      );
    }
    if (table === 'entra_contact_links') {
      return entraLinkRows.filter(
        (row) =>
          (!state.ids || state.ids.includes(String(row.contact_name_id))) &&
          Object.entries(state.filter).every(([key, value]) => row[key] === value)
      );
    }
    return [];
  };
  qb.where = vi.fn((arg: Record<string, unknown>) => {
    Object.assign(state.filter, arg ?? {});
    return qb;
  });
  qb.andWhere = qb.where;
  qb.whereIn = vi.fn((_column: string, ids: string[]) => {
    state.ids = ids.map(String);
    return qb;
  });
  qb.orderBy = vi.fn(() => qb);
  qb.select = vi.fn(async () => rowsFor());
  qb.first = vi.fn(async () => rowsFor()[0]);
  qb.then = (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rowsFor()).then(resolve);
  return qb;
}

const knexMock: any = vi.fn((table: string) => queryBuilder(table));
knexMock.raw = vi.fn((sql: string, binding?: unknown) => ({ sql, binding }));

vi.mock('server/src/lib/db', () => ({ createTenantKnex: createTenantKnexMock }));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: (table: string) => queryBuilder(table) }),
  withTransaction: async (_knex: unknown, callback: (trx: unknown) => unknown) =>
    callback({ fn: { now: () => 'now()' } }),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: {
    createContact: createContactMock,
    updateContact: updateContactMock,
    getContactById: getContactByIdMock,
  },
}));

vi.mock('@alga-psa/shared/lib/contacts/contactEvents', () => ({
  queueContactCreated: vi.fn(),
  trackContactUpdates: trackContactUpdatesMock,
}));

vi.mock('@ee/lib/integrations/hudu/huduClient', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  createHuduClient: async () => ({
    getAssets: getAssetsMock,
    getAssetLayout: getAssetLayoutMock,
    createAsset: createAssetMock,
    updateAsset: updateAssetMock,
    archiveAsset: archiveAssetMock,
  }),
}));

vi.mock('@ee/lib/integrations/hudu/companyMapping', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  resolveHuduCompanyIdForClient: resolveHuduCompanyIdForClientMock,
}));

vi.mock('@ee/lib/integrations/hudu/contactMapping', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getHuduContactMappingRows: getHuduContactMappingRowsMock,
  setHuduContactMappingRow: setHuduContactMappingRowMock,
  updateHuduContactMappingMetadata: updateMetadataMock,
  realignHuduContactMappingRealm: realignRealmMock,
}));

vi.mock('@ee/lib/integrations/hudu/referenceData', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  buildHuduRecordUrl: () => 'https://hudu.example.com/a/abc',
}));

async function loadCore() {
  return import('@ee/lib/integrations/hudu/contactSyncCore');
}

/** The REAL projection + hash, so an echo-suppressing fingerprint can be built. */
async function loadFingerprints() {
  const [core, fingerprint] = await Promise.all([
    import('@ee/lib/integrations/hudu/contactSyncCore'),
    import('@ee/lib/integrations/hudu/syncFingerprint'),
  ]);
  return { projectHuduPerson: core.projectHuduPerson, huduPayloadHash: fingerprint.huduPayloadHash };
}

function config(
  direction: HuduSyncDirection,
  overrides: Partial<HuduContactSyncSettings> = {}
): HuduContactSyncConfig {
  return {
    settings: {
      enabled: true,
      direction,
      layout_ids: [LAYOUT],
      field_map: FIELD_MAP,
      deactivation: 'mirror' as const,
      ...overrides,
    },
    layoutIds: [LAYOUT],
    baseUrl: 'https://hudu.example.com',
  };
}

function huduPerson(overrides: Record<string, unknown> = {}) {
  return {
    id: 23,
    company_id: 1,
    asset_layout_id: LAYOUT,
    name: 'Sarah Chen',
    archived: false,
    updated_at: '2026-12-02T10:00:00.000Z',
    fields: [
      { label: 'Email Address', value: 'sarah.chen@example.com', position: 2 },
      { label: 'Cell Phone Number', value: '(555) 200-3001', position: 5 },
      { label: 'Title', value: 'Finance Manager', position: 8 },
      { label: 'Notes', value: '<p>Primary billing contact.</p>', position: 12 },
    ],
    ...overrides,
  };
}

function mappingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'map-1',
    tenant: TENANT,
    integration_type: 'hudu',
    alga_entity_type: 'contact',
    alga_entity_id: 'contact-1',
    external_entity_id: '23',
    external_realm_id: HUDU_COMPANY,
    sync_status: 'manual_link',
    last_synced_at: null,
    metadata: {},
    created_at: 'x',
    updated_at: 'x',
    contact_name: 'Sarah Chen',
    contact_email: 'sarah.chen@example.com',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  contactRows = [];
  phoneRows = [];
  entraLinkRows = [];
  clientRows = [];
  createTenantKnexMock.mockResolvedValue({ knex: knexMock, tenant: TENANT });
  resolveHuduCompanyIdForClientMock.mockResolvedValue(HUDU_COMPANY);
  getAssetsMock.mockResolvedValue([]);
  // The push reads the layout's live field labels; by default every label the
  // field map names is present, so nothing is filtered.
  getAssetLayoutMock.mockResolvedValue({
    id: LAYOUT,
    name: 'People',
    fields: Object.values(FIELD_MAP).map((label, index) => ({ label, position: index })),
  });
  getHuduContactMappingRowsMock.mockResolvedValue([]);
  updateMetadataMock.mockResolvedValue(1);
  realignRealmMock.mockResolvedValue(1);
  setHuduContactMappingRowMock.mockImplementation(async (_knex, _tenant, input) => ({
    ok: true,
    mapping: mappingRow({
      id: 'map-new',
      alga_entity_id: input.contactId,
      external_entity_id: String(input.huduAssetId),
      // A parked row comes back parked, as the real writer stores it.
      sync_status: input.pending ? 'suggested' : 'manual_link',
      metadata: input.metadata ?? {},
    }),
  }));
  updateContactMock.mockResolvedValue({});
  getContactByIdMock.mockResolvedValue({ contact_name_id: 'contact-1', full_name: 'Sarah Chen' });
});

describe('gates', () => {
  it('returns disabled when contact sync is off', async () => {
    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
      config: config('pull', { enabled: false }),
    });
    expect(result).toEqual({ state: 'disabled' });
    expect(getAssetsMock).not.toHaveBeenCalled();
  });

  it('returns no_layouts when no People layout is designated', async () => {
    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
      config: { ...config('pull'), layoutIds: [] },
    });
    expect(result).toEqual({ state: 'no_layouts' });
  });

  it('returns unmapped when the client has no Hudu company', async () => {
    resolveHuduCompanyIdForClientMock.mockResolvedValue(null);
    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });
    expect(result).toEqual({ state: 'unmapped' });
  });

  it('reads one Hudu page per designated layout', async () => {
    const { syncHuduClientContactsCore } = await loadCore();
    await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
      config: { ...config('pull'), layoutIds: [21, 30] },
    });
    expect(getAssetsMock).toHaveBeenCalledTimes(2);
    expect(getAssetsMock).toHaveBeenCalledWith(1, { asset_layout_id: 21 });
    expect(getAssetsMock).toHaveBeenCalledWith(1, { asset_layout_id: 30 });
  });
});

/**
 * ContactModel.createContact really does commit a row, so the fake has to grow
 * one too — the pull reads the created contact back to fingerprint it.
 */
function createsContactRow(updatedAt = '2026-12-05T11:00:00.000Z') {
  createContactMock.mockImplementation(async () => {
    contactRows.push({
      contact_name_id: 'contact-new',
      client_id: CLIENT,
      full_name: 'Sarah Chen',
      email: 'sarah.chen@example.com',
      role: 'Finance Manager',
      notes: 'Primary billing contact.',
      is_inactive: false,
      updated_at: updatedAt,
    });
    return { contact_name_id: 'contact-new' };
  });
}

describe('pull', () => {
  it('creates a contact from an unmatched Hudu person and maps it', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    createsContactRow();
    contactRows = [];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', created: 1, failed: 0, stale: 0 });
    expect(createContactMock).toHaveBeenCalledWith(
      expect.objectContaining({
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        client_id: CLIENT,
        role: 'Finance Manager',
        // RichText notes arrive as HTML and are flattened to plain text.
        notes: 'Primary billing contact.',
        phone_numbers: [
          { phone_number: '(555) 200-3001', canonical_type: 'mobile', is_default: true },
        ],
      }),
      TENANT,
      expect.anything(),
      { allowMissingEmail: true }
    );
    expect(setHuduContactMappingRowMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({ contactId: 'contact-new', huduAssetId: 23, huduCompanyId: HUDU_COMPANY })
    );
  });

  it('updates a mapped contact only where the Hudu value differs', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: 'Accountant', // differs from Hudu's "Finance Manager"
        notes: 'Primary billing contact.',
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];
    phoneRows = [{ contact_name_id: 'contact-1', phone_number: '(555) 200-3001' }];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', updated: 1, created: 0 });
    expect(updateContactMock).toHaveBeenCalledWith('contact-1', { role: 'Finance Manager' }, TENANT, expect.anything(), expect.objectContaining({ source: 'hudu_sync' }));
  });

  /**
   * ContactModel lower-cases the primary email on every write, so a Hudu
   * address with any upper-case letter (the norm in an AD export) can never
   * read back verbatim. A verbatim compare re-wrote and re-counted the contact
   * on EVERY run — and under `pull` no hash suppression absorbs it.
   */
  it('IDEMPOTENT: a mixed-case Hudu email is not a change', async () => {
    getAssetsMock.mockResolvedValue([
      huduPerson({
        fields: [
          { label: 'Email Address', value: 'Sarah.Chen@Example.com', position: 2 },
          { label: 'Cell Phone Number', value: '(555) 200-3001', position: 5 },
          { label: 'Title', value: 'Finance Manager', position: 8 },
          { label: 'Notes', value: '<p>Primary billing contact.</p>', position: 12 },
        ],
      }),
    ]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        // What ContactModel stored the first time this person was pulled.
        email: 'sarah.chen@example.com',
        role: 'Finance Manager',
        notes: 'Primary billing contact.',
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];
    phoneRows = [{ contact_name_id: 'contact-1', phone_number: '(555) 200-3001' }];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', updated: 0, created: 0, failed: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
  });

  it('a genuinely different Hudu email is still written', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 's.chen@example.com',
        role: 'Finance Manager',
        notes: 'Primary billing contact.',
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];
    phoneRows = [{ contact_name_id: 'contact-1', phone_number: '(555) 200-3001' }];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', updated: 1 });
    expect(updateContactMock).toHaveBeenCalledWith(
      'contact-1',
      { email: 'sarah.chen@example.com' },
      TENANT,
      expect.anything(),
      expect.objectContaining({ source: 'hudu_sync' })
    );
  });

  it('ENTRA-WON: never writes fields on a contact with an active Entra link', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Different Name',
        email: 'old@example.com',
        role: 'Accountant',
        notes: null,
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];
    entraLinkRows = [{ contact_name_id: 'contact-1', link_status: 'active' }];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', entraSkipped: 1, updated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
  });

  it('an INACTIVE Entra link does not protect the contact', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: 'Accountant',
        notes: 'Primary billing contact.',
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];
    phoneRows = [{ contact_name_id: 'contact-1', phone_number: '(555) 200-3001' }];
    entraLinkRows = [{ contact_name_id: 'contact-1', link_status: 'inactive' }];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', updated: 1, entraSkipped: 0 });
  });

  it('ECHO SUPPRESSION (two_way): a person identical to our last pull is skipped', async () => {
    const { huduPayloadHash } = await import('@ee/lib/integrations/hudu/syncFingerprint');
    // The PULL fingerprint is the projection shape — the only shape the pull
    // ever compares. (A push-shaped hash must never match here: the two live in
    // separate namespaces, which is why each direction stamps both.)
    const pullHash = huduPayloadHash({
      full_name: 'Sarah Chen',
      email: 'sarah.chen@example.com',
      phone: '(555) 200-3001',
      role: 'Finance Manager',
      notes: 'Primary billing contact.',
    });

    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({
        metadata: {
          last_pull_hash: pullHash,
          hudu_updated_at: '2026-12-02T10:00:00.000Z',
          alga_updated_at: '2026-12-01T10:00:00.000Z',
        },
      }),
    ]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'different@example.com', // would otherwise be overwritten
        role: 'Accountant',
        notes: null,
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
      config: config('two_way'),
    });

    // Both halves of the two_way run stand down: the pull because Hudu is
    // identical to what we applied, the push because Hudu is the newer side.
    expect(result).toMatchObject({ state: 'ok', skipped: 2, updated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
    expect(updateAssetMock).not.toHaveBeenCalled();
  });

  it('a pull stamps the PUSH fingerprint too, so the write cannot bounce back', async () => {
    const { huduPayloadHash } = await import('@ee/lib/integrations/hudu/syncFingerprint');
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: 'Accountant',
        notes: 'Primary billing contact.',
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];
    phoneRows = [{ contact_name_id: 'contact-1', phone_number: '(555) 200-3001' }];

    const { syncHuduClientContactsCore } = await loadCore();
    await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    // The contact row the fake serves is unchanged by the write, so the push
    // fingerprint is the payload for exactly those values.
    const expectedPushHash = huduPayloadHash({
      name: 'Sarah Chen',
      custom_fields: {
        'Email Address': 'sarah.chen@example.com',
        'Cell Phone Number': '(555) 200-3001',
        Title: 'Accountant',
        Notes: 'Primary billing contact.',
      },
    });
    expect(updateMetadataMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      'map-1',
      expect.objectContaining({
        last_pull_hash: expect.any(String),
        last_push_hash: expectedPushHash,
        alga_updated_at: '2026-12-01T10:00:00.000Z',
      }),
      expect.anything()
    );
  });

  it('NO RESURRECTION: a contact the tenant deactivated stays inactive', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: 'Finance Manager',
        notes: 'Primary billing contact.',
        is_inactive: true,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];
    phoneRows = [{ contact_name_id: 'contact-1', phone_number: '(555) 200-3001' }];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', updated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
  });

  it('reactivates only on a real archived→live transition under mirror', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: { hudu_archived: true, stale: true } }),
    ]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: 'Finance Manager',
        notes: 'Primary billing contact.',
        is_inactive: true,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];
    phoneRows = [{ contact_name_id: 'contact-1', phone_number: '(555) 200-3001' }];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', updated: 1 });
    expect(updateContactMock).toHaveBeenCalledWith(
      'contact-1',
      { is_inactive: false },
      TENANT,
      expect.anything(),
      expect.objectContaining({ source: 'hudu_sync' })
    );
  });

  it('keeps the contact’s other phone numbers when Hudu adds one', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: 'Finance Manager',
        notes: 'Primary billing contact.',
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];
    phoneRows = [
      {
        contact_name_id: 'contact-1',
        contact_phone_number_id: 'phone-work',
        phone_number: '(555) 100-9000',
        extension: '204',
        canonical_type: 'work',
        is_default: true,
        display_order: 0,
      },
    ];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', updated: 1 });
    expect(updateContactMock).toHaveBeenCalledWith(
      'contact-1',
      {
        phone_numbers: [
          { phone_number: '(555) 200-3001', canonical_type: 'mobile', is_default: true, display_order: 0 },
          {
            contact_phone_number_id: 'phone-work',
            phone_number: '(555) 100-9000',
            extension: '204',
            canonical_type: 'work',
            is_default: false,
            display_order: 1,
          },
        ],
      },
      TENANT,
      expect.anything(),
      expect.objectContaining({ source: 'hudu_sync' })
    );
    // A phone-only change must still be ANNOUNCED. `phone_numbers` is the key
    // the UI's own update action passes, and the payload builder drops
    // `updated_at`, so withholding it published no CONTACT_UPDATED at all: the
    // new number never reached the search index (phone tokens are indexed) and
    // no workflow subscribed to the event fired.
    expect(trackContactUpdatesMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      ['contact-1'],
      ['phone_numbers'],
      expect.any(Function),
      { actorUserId: ACTOR }
    );
  });

  it('NO SILENT FUZZY LINKS: a near-name match is parked for review, never written', async () => {
    getAssetsMock.mockResolvedValue([huduPerson({ id: 31, name: 'Sarah Chenn', fields: [] })]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: 'Finance Manager',
        notes: null,
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', needsReview: 1, created: 0, updated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
    expect(createContactMock).not.toHaveBeenCalled();
    expect(setHuduContactMappingRowMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({
        contactId: 'contact-1',
        huduAssetId: 31,
        pending: true,
        metadata: expect.objectContaining({ match_source: 'fuzzy_name' }),
      })
    );
  });

  it('never adopts a SHARED MAILBOX as a Hudu person: the link is parked', async () => {
    // The push refuses to create a person from support@; the pull must refuse
    // to hand a person's name, role and phone to that mailbox row. Neither
    // direction may link one on its own, and creating a second contact for the
    // address is not an option either (tenant-wide email uniqueness).
    getAssetsMock.mockResolvedValue([
      huduPerson({ id: 41, name: 'Support Team', fields: [{ label: 'Email Address', value: 'support@example.com' }] }),
    ]);
    contactRows = [
      {
        contact_name_id: 'contact-mbx',
        client_id: CLIENT,
        full_name: 'Support Mailbox',
        email: 'support@example.com',
        role: null,
        notes: null,
        is_inactive: false,
        contact_kind: 'shared_mailbox',
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', needsReview: 1, created: 0, updated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
    expect(createContactMock).not.toHaveBeenCalled();
    expect(setHuduContactMappingRowMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({ contactId: 'contact-mbx', huduAssetId: 41, pending: true })
    );
    // And the admin is told which mailbox, in words.
    expect((result as { issues: string[] }).issues.join(' ')).toMatch(
      /shared mailbox "Support Mailbox"/
    );
  });

  it('a parked link stays inert on the next run', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({ sync_status: 'suggested', metadata: { match_source: 'fuzzy_name' } }),
    ]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'other@example.com',
        role: 'Accountant',
        notes: null,
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
      config: config('two_way'),
    });

    // Counted once for the record, not once per direction.
    expect(result).toMatchObject({ state: 'ok', needsReview: 1, updated: 0, pushedUpdated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
    expect(updateAssetMock).not.toHaveBeenCalled();
  });

  it('re-aligns a mapping left in the client’s PREVIOUS Hudu company', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow({ external_realm_id: '99' })]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: 'Finance Manager',
        notes: 'Primary billing contact.',
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];
    phoneRows = [{ contact_name_id: 'contact-1', phone_number: '(555) 200-3001' }];
    updateAssetMock.mockResolvedValue({ id: 23, name: 'Sarah Chen', updated_at: '2026-12-03T11:00:00.000Z' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    // The existing link is reused and re-stamped — no duplicate person.
    expect(realignRealmMock).toHaveBeenCalledWith(expect.anything(), TENANT, 'map-1', HUDU_COMPANY);
    expect(createAssetMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ok', failed: 0 });
  });

  it('archived in Hudu ⇒ stale mapping + deactivated contact under mirror policy', async () => {
    getAssetsMock.mockResolvedValue([huduPerson({ archived: true })]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: null,
        notes: null,
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', stale: 1, updated: 1 });
    expect(updateContactMock).toHaveBeenCalledWith('contact-1', { is_inactive: true }, TENANT, expect.anything(), expect.objectContaining({ source: 'hudu_sync' }));
  });

  it('archived in Hudu leaves the contact alone under the ignore policy', async () => {
    getAssetsMock.mockResolvedValue([huduPerson({ archived: true })]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    contactRows = [
      {
        contact_name_id: 'contact-1',
        client_id: CLIENT,
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: null,
        notes: null,
        is_inactive: false,
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
      config: config('pull', { deactivation: 'ignore' }),
    });

    expect(result).toMatchObject({ state: 'ok', stale: 1, updated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
  });

  it('a vanished Hudu person flags the mapping stale and never deletes the contact', async () => {
    getAssetsMock.mockResolvedValue([]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', stale: 1 });
    expect(updateMetadataMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      'map-1',
      { stale: true },
      expect.any(String)
    );
  });

  it('a mapped contact that was DELETED flags the link, it is not a failure', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    // The contact the link names no longer exists.
    contactRows = [];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    // Counting this `failed` reported a permanent failure on every later run,
    // and re-creating the contact would resurrect a deleted record.
    expect(result).toMatchObject({ state: 'ok', failed: 0, created: 0, stale: 1 });
    expect(createContactMock).not.toHaveBeenCalled();
    expect(updateMetadataMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      'map-1',
      expect.objectContaining({ stale: true, alga_missing: true }),
      expect.any(String)
    );
  });

  /**
   * The one failure a correctly configured sync still hits. Contact emails are
   * unique per TENANT, so a Hudu person whose address belongs to another
   * client's contact cannot be created — and "1 failed", repeated on every
   * run, told the admin neither which record nor why.
   */
  it('explains a cross-client email clash instead of only counting a failure', async () => {
    getAssetsMock.mockResolvedValue([huduPerson()]);
    contactRows = [
      {
        contact_name_id: 'contact-9',
        // Another client's contact already holds the address.
        client_id: 'other-client',
        full_name: 'Sarah Chen',
        email: 'sarah.chen@example.com',
        role: null,
        notes: null,
        is_inactive: false,
        updated_at: '2026-11-01T10:00:00.000Z',
      },
    ];
    clientRows = [{ client_id: 'other-client', client_name: 'Beta Corp' }];
    createContactMock.mockRejectedValue(
      new Error('EMAIL_EXISTS: A contact with email sarah.chen@example.com already exists')
    );

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', failed: 1, created: 0 });
    const [issue] = (result as { issues: string[] }).issues;
    expect(issue).toContain('Sarah Chen');
    expect(issue).toContain('sarah.chen@example.com');
    expect(issue).toContain('Beta Corp');
    expect(issue).toContain('unique per tenant');
  });

  it('skips a Hudu person with no name rather than creating a nameless contact', async () => {
    getAssetsMock.mockResolvedValue([huduPerson({ name: '   ' })]);

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', skipped: 1, created: 0 });
    expect(createContactMock).not.toHaveBeenCalled();
  });
});

describe('push', () => {
  const liveContact = {
    contact_name_id: 'contact-1',
    client_id: CLIENT,
    full_name: 'Sarah Chen',
    email: 'sarah.chen@example.com',
    role: 'Finance Manager',
    notes: 'Primary billing contact.',
    is_inactive: false,
    updated_at: '2026-12-03T10:00:00.000Z',
  };

  it('creates a Hudu person for an unmapped contact, keyed by the Hudu LABEL', async () => {
    contactRows = [liveContact];
    phoneRows = [{ contact_name_id: 'contact-1', phone_number: '(555) 200-3001' }];
    createAssetMock.mockResolvedValue({ id: 77, name: 'Sarah Chen', updated_at: '2026-12-03T11:00:00.000Z' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', pushedCreated: 1 });
    expect(createAssetMock).toHaveBeenCalledWith(1, {
      name: 'Sarah Chen',
      asset_layout_id: LAYOUT,
      custom_fields: {
        'Email Address': 'sarah.chen@example.com',
        'Cell Phone Number': '(555) 200-3001',
        Title: 'Finance Manager',
        Notes: 'Primary billing contact.',
      },
    });
  });

  it('updates the mapped Hudu person when the contact changed', async () => {
    contactRows = [liveContact];
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    updateAssetMock.mockResolvedValue({ id: 23, name: 'Sarah Chen', updated_at: '2026-12-03T11:00:00.000Z' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1 });
    expect(updateAssetMock).toHaveBeenCalledWith(1, 23, expect.objectContaining({ name: 'Sarah Chen' }));
    expect(createAssetMock).not.toHaveBeenCalled();
  });

  const pushHashFor = async (fields: Record<string, string>) => {
    const { huduPayloadHash } = await import('@ee/lib/integrations/hudu/syncFingerprint');
    return huduPayloadHash({ name: 'Sarah Chen', custom_fields: fields });
  };

  const liveFields = {
    'Email Address': 'sarah.chen@example.com',
    Title: 'Finance Manager',
    Notes: 'Primary billing contact.',
  };

  it('ECHO SUPPRESSION: skips a contact whose payload AND Hudu person are unchanged', async () => {
    contactRows = [liveContact];
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({
        metadata: {
          last_push_hash: await pushHashFor(liveFields),
          // What Hudu reported the last time we wrote it.
          hudu_updated_at: '2026-12-02T10:00:00.000Z',
        },
      }),
    ]);
    getAssetsMock.mockResolvedValue([huduPerson()]);

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', skipped: 1, pushedUpdated: 0 });
    expect(updateAssetMock).not.toHaveBeenCalled();
  });

  it('re-asserts when the Hudu person drifted since our last push', async () => {
    contactRows = [liveContact];
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({
        metadata: {
          last_push_hash: await pushHashFor(liveFields),
          hudu_updated_at: '2026-11-01T10:00:00.000Z', // someone edited Hudu after that
        },
      }),
    ]);
    getAssetsMock.mockResolvedValue([huduPerson()]);
    updateAssetMock.mockResolvedValue({ id: 23, name: 'Sarah Chen', updated_at: '2026-12-03T11:00:00.000Z' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1 });
    expect(updateAssetMock).toHaveBeenCalled();
  });

  it('drops a field-map label the Hudu layout no longer defines (Hudu raises on it)', async () => {
    contactRows = [liveContact];
    getAssetLayoutMock.mockResolvedValue({
      id: LAYOUT,
      name: 'People',
      // "Notes" was removed from the layout in Hudu.
      fields: [
        { label: 'Email Address', position: 0 },
        { label: 'Cell Phone Number', position: 1 },
        { label: 'Title', position: 2 },
      ],
    });
    createAssetMock.mockResolvedValue({ id: 77, name: 'Sarah Chen', updated_at: '2026-12-03T11:00:00.000Z' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', pushedCreated: 1, failed: 0 });
    expect(createAssetMock).toHaveBeenCalledWith(1, {
      name: 'Sarah Chen',
      asset_layout_id: LAYOUT,
      custom_fields: {
        'Email Address': 'sarah.chen@example.com',
        Title: 'Finance Manager',
      },
    });
  });

  it('a deactivated contact archives the Hudu person under the mirror policy', async () => {
    contactRows = [{ ...liveContact, is_inactive: true }];
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    archiveAssetMock.mockResolvedValue({ id: 23, archived: true });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1 });
    expect(archiveAssetMock).toHaveBeenCalledWith(1, 23);
    expect(updateAssetMock).not.toHaveBeenCalled();
  });

  it('never creates a Hudu person for a contact that is already inactive', async () => {
    contactRows = [{ ...liveContact, is_inactive: true }];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', skipped: 1, pushedCreated: 0 });
    expect(createAssetMock).not.toHaveBeenCalled();
  });

  it('leaves a mapped person that VANISHED from Hudu alone instead of 404ing', async () => {
    contactRows = [{ ...liveContact, role: 'Something new' }];
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);
    // The Hudu person is gone from the designated layouts.
    getAssetsMock.mockResolvedValue([]);

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    // The end-of-run sweep flags the link stale; writing to the dead id would
    // fail on every run forever.
    expect(result).toMatchObject({ state: 'ok', skipped: 1, stale: 1, failed: 0, pushedUpdated: 0 });
    expect(updateAssetMock).not.toHaveBeenCalled();
    expect(createAssetMock).not.toHaveBeenCalled();
  });

  /**
   * LINK BEFORE CREATE. The matcher used to run inside the pull branch only,
   * so a push-direction sync consulted nothing: every contact already present
   * in the Hudu layout was created a SECOND time, on the very first run, and
   * nothing in AlgaPSA can delete a Hudu person again.
   */
  it('adopts the Hudu person with the same email instead of duplicating it', async () => {
    contactRows = [liveContact];
    // Already in the designated layout under the same address, unmapped.
    getAssetsMock.mockResolvedValue([huduPerson()]);
    getHuduContactMappingRowsMock.mockResolvedValue([]);
    updateAssetMock.mockResolvedValue({
      id: 23,
      name: 'Sarah Chen',
      updated_at: '2026-12-03T11:00:00.000Z',
    });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(createAssetMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ok', pushedCreated: 0, pushedUpdated: 1 });
    expect(updateAssetMock).toHaveBeenCalledWith(1, 23, expect.objectContaining({ name: 'Sarah Chen' }));
    expect(setHuduContactMappingRowMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({
        contactId: 'contact-1',
        huduAssetId: 23,
        metadata: expect.objectContaining({ match_source: 'email' }),
      })
    );
  });

  it('parks a push-side NAME match for review rather than creating a second person', async () => {
    contactRows = [{ ...liveContact, email: null }];
    getAssetsMock.mockResolvedValue([huduPerson({ id: 31, name: 'Sarah Chenn', fields: [] })]);

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', needsReview: 1, pushedCreated: 0, pushedUpdated: 0 });
    expect(createAssetMock).not.toHaveBeenCalled();
    expect(updateAssetMock).not.toHaveBeenCalled();
    expect(setHuduContactMappingRowMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({ huduAssetId: 31, pending: true })
    );
  });

  it('waits for the next run when the adopting link cannot be written', async () => {
    contactRows = [liveContact];
    getAssetsMock.mockResolvedValue([huduPerson()]);
    setHuduContactMappingRowMock.mockResolvedValue({
      ok: false,
      code: 'hudu_asset_already_mapped',
      message: 'Hudu asset 23 is already mapped to another contact. Clear that mapping first.',
    });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    // Creating the person anyway is the duplicate the link exists to prevent.
    expect(createAssetMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ok', failed: 1, pushedCreated: 0 });
    expect((result as { issues: string[] }).issues[0]).toContain('already mapped');
  });

  it('filters fields against the layout the mapped person actually lives in', async () => {
    const STAFF_LAYOUT = 22;
    contactRows = [liveContact];
    getAssetsMock.mockImplementation(async (_companyId: number, params: Record<string, number>) =>
      params.asset_layout_id === STAFF_LAYOUT
        ? [huduPerson({ id: 44, asset_layout_id: STAFF_LAYOUT })]
        : []
    );
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow({ external_entity_id: '44' })]);
    getAssetLayoutMock.mockImplementation(async (layoutId: number) =>
      layoutId === STAFF_LAYOUT
        ? {
            id: STAFF_LAYOUT,
            name: 'Staff',
            fields: [
              { label: 'Email Address', position: 0 },
              { label: 'Notes', position: 1 },
            ],
          }
        : { id: LAYOUT, name: 'People', fields: [{ label: 'Title', position: 0 }] }
    );
    updateAssetMock.mockResolvedValue({ id: 44, name: 'Sarah Chen', updated_at: 'x' });

    const twoLayouts = config('push', { layout_ids: [LAYOUT, STAFF_LAYOUT] });
    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
      config: { ...twoLayouts, layoutIds: [LAYOUT, STAFF_LAYOUT] },
    });

    // Layout 21's labels would have dropped the email this person's layout DOES
    // define and sent a Title it does not — a 422 on every single run.
    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1, failed: 0 });
    expect(updateAssetMock).toHaveBeenCalledWith(1, 44, {
      name: 'Sarah Chen',
      custom_fields: {
        'Email Address': 'sarah.chen@example.com',
        Notes: 'Primary billing contact.',
      },
    });
    expect(getAssetLayoutMock).toHaveBeenCalledWith(STAFF_LAYOUT);
  });

  it('never pushes a shared mailbox as a Hudu person', async () => {
    contactRows = [
      {
        ...liveContact,
        contact_name_id: 'contact-mbx',
        full_name: 'Support Mailbox',
        email: 'support@example.com',
        contact_kind: 'shared_mailbox',
      },
      { ...liveContact, contact_kind: 'person' },
    ];
    createAssetMock.mockResolvedValue({ id: 77, name: 'Sarah Chen', updated_at: 'x' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    // The person is mirrored; the routing address is not a person at all.
    expect(result).toMatchObject({ state: 'ok', pushedCreated: 1, skipped: 1 });
    expect(createAssetMock).toHaveBeenCalledTimes(1);
    expect(createAssetMock).toHaveBeenCalledWith(1, expect.objectContaining({ name: 'Sarah Chen' }));
  });

  it('isolates a per-record Hudu failure and keeps going', async () => {
    contactRows = [
      liveContact,
      { ...liveContact, contact_name_id: 'contact-2', full_name: 'James Rivera', email: 'james@example.com' },
    ];
    createAssetMock
      .mockRejectedValueOnce(new Error('422 validation'))
      .mockResolvedValueOnce({ id: 78, name: 'James Rivera', updated_at: 'x' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', failed: 1, pushedCreated: 1 });
  });
});

/**
 * ARCHIVED PEOPLE. Hudu lists its soft-deleted assets (GET
 * /companies/{id}/assets narrows on `archived` only when the parameter is
 * given), so an archived person reaches the push as an ordinary record. It
 * takes no write in either direction: a push that adopted or updated one filed
 * a live contact's details into a record nobody in Hudu can see, and cleared
 * the `stale` flag the pull sets for that same person.
 */
describe('an archived Hudu person takes no write from the push', () => {
  const liveContact = {
    contact_name_id: 'contact-1',
    client_id: CLIENT,
    full_name: 'Sarah Chen',
    email: 'sarah.chen@example.com',
    role: 'Finance Manager',
    notes: 'Primary billing contact.',
    is_inactive: false,
    updated_at: '2026-12-03T10:00:00.000Z',
  };

  it('never updates a mapped person that is archived in Hudu', async () => {
    contactRows = [{ ...liveContact, role: 'Something new' }];
    getAssetsMock.mockResolvedValue([huduPerson({ archived: true })]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(updateAssetMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 0, stale: 1, failed: 0 });
    expect(updateMetadataMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      'map-1',
      expect.objectContaining({ stale: true, hudu_archived: true }),
      expect.any(String)
    );
  });

  it('flags an archived person once, not once per run', async () => {
    contactRows = [{ ...liveContact, role: 'Something new' }];
    getAssetsMock.mockResolvedValue([huduPerson({ archived: true })]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: { stale: true, hudu_archived: true } }),
    ]);

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    // A People layout full of archived ex-staff must not inflate the counter.
    expect(result).toMatchObject({ state: 'ok', stale: 0, skipped: 1 });
    expect(updateMetadataMock).not.toHaveBeenCalled();
  });

  it('never re-archives a person Hudu already archived', async () => {
    contactRows = [{ ...liveContact, is_inactive: true }];
    getAssetsMock.mockResolvedValue([huduPerson({ archived: true })]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: { stale: true, hudu_archived: true } }),
    ]);

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(archiveAssetMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 0, skipped: 1 });
  });

  it('parks an archived email match instead of adopting it', async () => {
    contactRows = [liveContact];
    // The same address, in the designated layout, soft-deleted: an ex-employee
    // who came back, or a dead record to be replaced — a human decides which.
    getAssetsMock.mockResolvedValue([huduPerson({ archived: true })]);
    getHuduContactMappingRowsMock.mockResolvedValue([]);

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(updateAssetMock).not.toHaveBeenCalled();
    expect(createAssetMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: 'ok',
      needsReview: 1,
      pushedCreated: 0,
      pushedUpdated: 0,
      failed: 0,
    });
    expect(setHuduContactMappingRowMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({
        huduAssetId: 23,
        pending: true,
        metadata: expect.objectContaining({
          match_source: 'email',
          stale: true,
          hudu_archived: true,
        }),
      })
    );
    expect((result as { issues: string[] }).issues[0]).toContain('archived');
  });

  it('two_way: the push does not clear the stale flag the pull just set', async () => {
    contactRows = [{ ...liveContact, role: 'Something new' }];
    getAssetsMock.mockResolvedValue([huduPerson({ archived: true })]);
    getHuduContactMappingRowsMock.mockResolvedValue([mappingRow()]);

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
      config: config('two_way', { deactivation: 'ignore' }),
    });

    // One record, one stale flag — and the badge does not depend on which
    // phase stamped last.
    expect(result).toMatchObject({
      state: 'ok',
      stale: 1,
      skipped: 1,
      updated: 0,
      pushedUpdated: 0,
      failed: 0,
    });
    expect(updateAssetMock).not.toHaveBeenCalled();
    expect(updateContactMock).not.toHaveBeenCalled();
    for (const call of updateMetadataMock.mock.calls) {
      expect(call[3]).not.toHaveProperty('stale', false);
    }
  });
});

describe('two_way newest-wins', () => {
  /**
   * Metadata for a link that HAS synced before. The recorded timestamps only
   * count as history when a fingerprint went with them; a link that never
   * synced falls back to plain newest-wins (recordedSyncTimestamps), which is
   * what a first link has to do.
   */
  const syncedMetadata = (at: string) => ({
    alga_updated_at: at,
    hudu_updated_at: at,
    last_pull_hash: 'prior-pull',
    last_push_hash: 'prior-push',
  });

  const contactRow = (updatedAt: string) => ({
    contact_name_id: 'contact-1',
    client_id: CLIENT,
    full_name: 'Sarah Chen',
    email: 'alga@example.com',
    role: 'Alga Role',
    notes: null,
    is_inactive: false,
    updated_at: updatedAt,
  });

  /**
   * FIRST LINK. The run that links a person for the first time has no history
   * to compare against, so the decision is plain newest-wins — both ways.
   *
   * The link row the pull writes carries Hudu's timestamp and no AlgaPSA one;
   * read as history that always made AlgaPSA "the side that changed", so the
   * first two_way run pushed AlgaPSA's older values over the Hudu person it had
   * just linked — with no conflict flag and no copy of what Hudu held.
   */
  describe('on the FIRST link', () => {
    const matchedContact = (updatedAt: string) => ({
      contact_name_id: 'contact-1',
      client_id: CLIENT,
      // Same address as the Hudu person: the matcher links them by exact email.
      email: 'sarah.chen@example.com',
      full_name: 'Sarah Chen',
      role: 'Accountant',
      notes: null,
      is_inactive: false,
      updated_at: updatedAt,
    });

    it('Hudu newer ⇒ the contact is updated and Hudu is NOT overwritten', async () => {
      getAssetsMock.mockResolvedValue([huduPerson({ updated_at: '2026-12-05T10:00:00.000Z' })]);
      // No mapping row yet — this run creates it.
      getHuduContactMappingRowsMock.mockResolvedValue([]);
      contactRows = [matchedContact('2026-12-01T10:00:00.000Z')];

      const { syncHuduClientContactsCore } = await loadCore();
      const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
        config: config('two_way'),
      });

      expect(result).toMatchObject({ state: 'ok', updated: 1, pushedUpdated: 0, created: 0 });
      expect(updateContactMock).toHaveBeenCalled();
      expect(updateAssetMock).not.toHaveBeenCalled();
    });

    it('AlgaPSA newer ⇒ Hudu takes the contact values', async () => {
      getAssetsMock.mockResolvedValue([huduPerson({ updated_at: '2026-12-01T10:00:00.000Z' })]);
      getHuduContactMappingRowsMock.mockResolvedValue([]);
      contactRows = [matchedContact('2026-12-05T10:00:00.000Z')];
      updateAssetMock.mockResolvedValue({ id: 23, name: 'Sarah Chen', updated_at: 'x' });

      const { syncHuduClientContactsCore } = await loadCore();
      const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
        config: config('two_way'),
      });

      expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1, updated: 0 });
      expect(updateContactMock).not.toHaveBeenCalled();
    });

    it('a contact it just CREATED is not pushed straight back to Hudu', async () => {
      getAssetsMock.mockResolvedValue([huduPerson()]);
      getHuduContactMappingRowsMock.mockResolvedValue([]);
      contactRows = [];
      createsContactRow();

      const { syncHuduClientContactsCore } = await loadCore();
      const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, {
        config: config('two_way'),
      });

      expect(result).toMatchObject({ state: 'ok', created: 1, failed: 0 });
      expect(updateAssetMock).not.toHaveBeenCalled();
      // Both fingerprints are stamped on the new link, so the NEXT run's push
      // recognises its own import instead of writing it back.
      const patch = updateMetadataMock.mock.calls.at(-1)?.[3] as Record<string, unknown>;
      expect(patch.last_pull_hash).toEqual(expect.any(String));
      expect(patch.last_push_hash).toEqual(expect.any(String));
      expect(patch.alga_updated_at).toBe('2026-12-05T11:00:00.000Z');
      expect(patch.hudu_updated_at).toBe('2026-12-02T10:00:00.000Z');
    });
  });

  it('Hudu newer ⇒ the contact takes the Hudu values', async () => {
    getAssetsMock.mockResolvedValue([huduPerson({ updated_at: '2026-12-05T10:00:00.000Z' })]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: syncedMetadata('2026-12-01T10:00:00.000Z') }),
    ]);
    contactRows = [contactRow('2026-12-01T10:00:00.000Z')];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', updated: 1 });
    expect(updateContactMock).toHaveBeenCalled();
    expect(updateAssetMock).not.toHaveBeenCalled();
  });

  it('AlgaPSA newer ⇒ Hudu takes the contact values', async () => {
    getAssetsMock.mockResolvedValue([huduPerson({ updated_at: '2026-12-01T10:00:00.000Z' })]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: syncedMetadata('2026-12-01T10:00:00.000Z') }),
    ]);
    contactRows = [contactRow('2026-12-05T10:00:00.000Z')];
    updateAssetMock.mockResolvedValue({ id: 23, name: 'Sarah Chen', updated_at: 'x' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1, updated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
  });

  /**
   * BOTH SIDES CHANGED. Nothing is written in either direction: the sync does
   * not pick a winner, the link is parked and an operator decides. An auto-pick
   * applied the losing side's deletion on a schedule nobody was watching.
   */
  it('both changed ⇒ parked as a conflict, and NOTHING is written', async () => {
    getAssetsMock.mockResolvedValue([huduPerson({ updated_at: '2026-12-04T10:00:00.000Z' })]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: syncedMetadata('2026-12-01T10:00:00.000Z') }),
    ]);
    contactRows = [contactRow('2026-12-05T10:00:00.000Z')];
    updateAssetMock.mockResolvedValue({ id: 23, name: 'Sarah Chen', updated_at: 'x' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', conflicts: 1, pushedUpdated: 0, updated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
    expect(updateAssetMock).not.toHaveBeenCalled();
    // The live pair is snapshotted so a later resolution can acknowledge the
    // losing side's change without another Hudu read.
    expect(updateMetadataMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      'map-1',
      expect.objectContaining({
        conflict: true,
        conflict_at: expect.any(String),
        conflict_alga_updated_at: '2026-12-05T10:00:00.000Z',
        conflict_hudu_updated_at: '2026-12-04T10:00:00.000Z',
      }),
      expect.any(String)
    );
  });

  it('a link already parked on a conflict is inert in both directions', async () => {
    getAssetsMock.mockResolvedValue([huduPerson({ updated_at: '2026-12-06T10:00:00.000Z' })]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({
        metadata: {
          ...syncedMetadata('2026-12-01T10:00:00.000Z'),
          conflict: true,
          conflict_at: '2026-12-05T00:00:00.000Z',
        },
      }),
    ]);
    contactRows = [contactRow('2026-12-07T10:00:00.000Z')];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    // Counted once for the record, not once per direction.
    expect(result).toMatchObject({ state: 'ok', conflicts: 1, updated: 0, pushedUpdated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
    expect(updateAssetMock).not.toHaveBeenCalled();
  });

  /**
   * REGRESSION. The pull's echo-suppression stamp used to record
   * `alga_updated_at` as well, which told the push the contact was already in
   * sync: every AlgaPSA-side edit whose Hudu counterpart had not moved was
   * silently dropped, i.e. two_way never pushed anything.
   */
  it('an AlgaPSA edit still reaches Hudu when the Hudu record is unchanged', async () => {
    const person = huduPerson({ updated_at: '2026-12-02T10:00:00.000Z' });
    getAssetsMock.mockResolvedValue([person]);
    const { projectHuduPerson, huduPayloadHash } = await loadFingerprints();
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({
        metadata: {
          alga_updated_at: '2026-12-01T10:00:00.000Z',
          hudu_updated_at: '2026-12-02T10:00:00.000Z',
          // Byte-identical to what Hudu now holds ⇒ the pull echo-suppresses.
          last_pull_hash: huduPayloadHash(projectHuduPerson(person as never, FIELD_MAP)),
          last_push_hash: 'prior-push',
        },
      }),
    ]);
    contactRows = [contactRow('2026-12-05T10:00:00.000Z')];
    updateAssetMock.mockResolvedValue({ id: 23, name: 'Sarah Chen', updated_at: 'x' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1, conflicts: 0 });
    expect(updateAssetMock).toHaveBeenCalled();
    expect(updateContactMock).not.toHaveBeenCalled();
    // The echo-suppressed pull may only acknowledge HUDU's clock.
    const pullPatch = updateMetadataMock.mock.calls[0]?.[3] as Record<string, unknown>;
    expect(pullPatch).not.toHaveProperty('alga_updated_at');
  });

  it('an Entra-owned contact still pushes its Entra-sourced values to Hudu', async () => {
    getAssetsMock.mockResolvedValue([huduPerson({ updated_at: '2026-12-02T10:00:00.000Z' })]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: syncedMetadata('2026-12-01T10:00:00.000Z') }),
    ]);
    contactRows = [contactRow('2026-12-05T10:00:00.000Z')];
    entraLinkRows = [{ contact_name_id: 'contact-1', link_status: 'active' }];
    updateAssetMock.mockResolvedValue({ id: 23, name: 'Sarah Chen', updated_at: 'x' });

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', entraSkipped: 1, pushedUpdated: 1 });
    expect(updateContactMock).not.toHaveBeenCalled();
    const entraPatch = updateMetadataMock.mock.calls[0]?.[3] as Record<string, unknown>;
    expect(entraPatch).not.toHaveProperty('alga_updated_at');
  });

  it('neither changed ⇒ nothing is written in either direction', async () => {
    getAssetsMock.mockResolvedValue([huduPerson({ updated_at: '2026-12-01T10:00:00.000Z' })]);
    getHuduContactMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: syncedMetadata('2026-12-01T10:00:00.000Z') }),
    ]);
    contactRows = [contactRow('2026-12-01T10:00:00.000Z')];

    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', updated: 0, pushedUpdated: 0 });
    expect(updateContactMock).not.toHaveBeenCalled();
    expect(updateAssetMock).not.toHaveBeenCalled();
  });
});

describe('transport failure', () => {
  it('surfaces a typed error without throwing out of the core', async () => {
    getAssetsMock.mockRejectedValue(new Error('Hudu rate limit exceeded (429).'));
    const { syncHuduClientContactsCore } = await loadCore();
    const result = await syncHuduClientContactsCore(TENANT, ACTOR, CLIENT, { config: config('pull') });
    expect(result).toMatchObject({ state: 'error' });
  });
});
