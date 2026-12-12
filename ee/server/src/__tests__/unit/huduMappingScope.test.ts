/**
 * Client-scope narrowing on the Hudu mapping surfaces.
 *
 * `system_settings` says WHO may administer the integration; it is tenant-wide
 * and is not a kernel resource type, so a co-managed seat technician whose role
 * was widened to hold it would otherwise read and rewrite every client's
 * contact links and KB links. The per-client run actions already ask the
 * kernel; these are the list and single-row paths that must agree with them.
 *
 * Auth, tier, knex and the knex-level row functions are mocked; the REAL
 * mappingScope.ts runs against a faked `createClientScopeContext`, so what is
 * under test is the gate each action applies, not the kernel itself.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = 'tenant-hudu-scope';
const IN_SCOPE_CLIENT = '11111111-1111-1111-1111-111111111111';
const OUT_OF_SCOPE_CLIENT = '22222222-2222-2222-2222-222222222222';
/** Hudu company id of the one client in the caller's portfolio. */
const IN_SCOPE_REALM = '4';
const OUT_OF_SCOPE_REALM = '9';

const internalUser = { user_id: 'user-1', tenant: TENANT, user_type: 'internal' };

const hasPermissionMock = vi.fn(async () => true);
const assertTierAccessMock = vi.fn();
const createTenantKnexMock = vi.fn(async () => ({ knex: knexCallableMock }));

/** Whether anything narrows this subject, and which ids/clients it admits. */
const scope = {
  narrowed: false,
  clients: [] as string[],
  contacts: [] as string[],
};

const narrowingApplySpy = vi.fn((query: unknown) => query);

/** `contacts` rows the direct knex reads in the actions return. */
let contactRow: { client_id: string } | null = { client_id: IN_SCOPE_CLIENT };
const knexCallableMock = vi.fn((_table: string) => {
  const qb: Record<string, unknown> = {};
  qb.where = vi.fn(() => qb);
  qb.first = vi.fn(async () => contactRow);
  return qb;
});

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (handler: (...args: unknown[]) => Promise<unknown>) =>
    (...args: unknown[]) =>
      handler(internalUser, { tenant: TENANT }, ...args),
  hasPermission: hasPermissionMock,
}));

vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({
  assertTierAccess: assertTierAccessMock,
}));

vi.mock('server/src/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
}));

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    narrowing: async (_resource: string, _alias?: string) => ({
      narrowed: scope.narrowed,
      apply: narrowingApplySpy,
    }),
    permits: async (resource: 'client' | 'contact', id: string) => {
      if (!scope.narrowed) return true;
      return resource === 'client' ? scope.clients.includes(id) : scope.contacts.includes(id);
    },
  }),
}));

/**
 * `huduScopedRealms` reads the client mapping rows through tenantDb; the fake
 * returns the one mapped company the narrowed caller may act on.
 */
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: () => {
      const qb: Record<string, unknown> = {};
      qb.where = vi.fn(() => qb);
      qb.andWhere = vi.fn(() => qb);
      qb.select = vi.fn(async () => [{ external_entity_id: IN_SCOPE_REALM }]);
      return qb;
    },
    tenantJoin: vi.fn(),
  }),
}));

const getHuduContactMappingRowsMock = vi.fn(async () => []);
const countHuduContactMappingRowsMock = vi.fn(async () => 0);
const getHuduContactMappingByIdMock = vi.fn();
const confirmHuduContactMappingRowMock = vi.fn(async () => 1);
const clearHuduContactMappingRowMock = vi.fn(async () => 1);
const updateHuduContactMappingMetadataMock = vi.fn(async () => 1);
const setHuduContactMappingRowMock = vi.fn(async () => ({ ok: true, mapping: { id: 'map-1' } }));

vi.mock('@ee/lib/integrations/hudu/contactMapping', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getHuduContactMappingRows: getHuduContactMappingRowsMock,
  countHuduContactMappingRows: countHuduContactMappingRowsMock,
  getHuduContactMappingById: getHuduContactMappingByIdMock,
  confirmHuduContactMappingRow: confirmHuduContactMappingRowMock,
  clearHuduContactMappingRow: clearHuduContactMappingRowMock,
  updateHuduContactMappingMetadata: updateHuduContactMappingMetadataMock,
  setHuduContactMappingRow: setHuduContactMappingRowMock,
}));

const getHuduKbMappingRowsMock = vi.fn(async () => []);
const countHuduKbMappingRowsMock = vi.fn(async () => 0);
const getHuduKbMappingByIdMock = vi.fn();
const getHuduKbMappingRealmsForDocumentsMock = vi.fn(async () => new Map());
const clearHuduKbMappingRowMock = vi.fn(async () => 1);
const setHuduKbMappingRowMock = vi.fn(async () => ({ ok: true, mapping: { id: 'kb-map-1' } }));
const updateHuduKbMappingMetadataMock = vi.fn(async () => 1);

vi.mock('@ee/lib/integrations/hudu/kbMapping', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getHuduKbMappingRows: getHuduKbMappingRowsMock,
  countHuduKbMappingRows: countHuduKbMappingRowsMock,
  getHuduKbMappingById: getHuduKbMappingByIdMock,
  getHuduKbMappingRealmsForDocuments: getHuduKbMappingRealmsForDocumentsMock,
  clearHuduKbMappingRow: clearHuduKbMappingRowMock,
  setHuduKbMappingRow: setHuduKbMappingRowMock,
  updateHuduKbMappingMetadata: updateHuduKbMappingMetadataMock,
}));

const resolveHuduCompanyIdForClientMock = vi.fn(async () => IN_SCOPE_REALM);
vi.mock('@ee/lib/integrations/hudu/companyMapping', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  resolveHuduCompanyIdForClient: resolveHuduCompanyIdForClientMock,
}));

/** A conflicted mapping row in the given realm. */
function conflictedKbRow(realm: string | null) {
  return {
    id: 'kb-map-1',
    alga_entity_id: 'doc-1',
    external_entity_id: '77',
    external_realm_id: realm,
    metadata: { conflict: true, conflict_at: '2026-12-11T00:00:00.000Z' },
  };
}

async function contactActions() {
  return import('@ee/lib/actions/integrations/huduContactSyncActions');
}

async function kbActions() {
  return import('@ee/lib/actions/integrations/huduKbSyncActions');
}

beforeEach(() => {
  vi.clearAllMocks();
  hasPermissionMock.mockResolvedValue(true);
  createTenantKnexMock.mockResolvedValue({ knex: knexCallableMock });
  scope.narrowed = false;
  scope.clients = [];
  scope.contacts = [];
  contactRow = { client_id: IN_SCOPE_CLIENT };
  getHuduContactMappingRowsMock.mockResolvedValue([]);
  countHuduContactMappingRowsMock.mockResolvedValue(0);
  getHuduKbMappingRowsMock.mockResolvedValue([]);
  countHuduKbMappingRowsMock.mockResolvedValue(0);
  setHuduContactMappingRowMock.mockResolvedValue({ ok: true, mapping: { id: 'map-1' } });
  setHuduKbMappingRowMock.mockResolvedValue({ ok: true, mapping: { id: 'kb-map-1' } });
  resolveHuduCompanyIdForClientMock.mockResolvedValue(IN_SCOPE_REALM);
});

describe('contact mapping list', () => {
  it('adds no predicate when nothing narrows the subject', async () => {
    const { listHuduContactMappings } = await contactActions();
    const result = await listHuduContactMappings();

    expect(result.success).toBe(true);
    expect(getHuduContactMappingRowsMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({ narrowing: undefined })
    );
    expect(countHuduContactMappingRowsMock).toHaveBeenCalledWith(expect.anything(), TENANT, {
      narrowing: undefined,
    });
  });

  it('narrows the rows AND the total for a narrowed subject', async () => {
    scope.narrowed = true;
    scope.contacts = ['contact-1'];
    const { listHuduContactMappings } = await contactActions();
    await listHuduContactMappings();

    const rowsFilter = getHuduContactMappingRowsMock.mock.calls[0][2] as { narrowing?: unknown };
    const countOptions = countHuduContactMappingRowsMock.mock.calls[0][2] as { narrowing?: unknown };
    // The same narrowing object on both, or the page and its total disagree.
    expect(rowsFilter.narrowing).toBeDefined();
    expect(countOptions.narrowing).toBe(rowsFilter.narrowing);
  });
});

describe('contact mapping writes', () => {
  it('refuses to confirm a link on a contact outside the portfolio', async () => {
    scope.narrowed = true;
    scope.contacts = ['other-contact'];
    getHuduContactMappingByIdMock.mockResolvedValue({ id: 'map-1', alga_entity_id: 'contact-1' });

    const { confirmHuduContactMapping } = await contactActions();
    const result = await confirmHuduContactMapping({ mappingId: 'map-1' });

    expect(result.success).toBe(false);
    expect(confirmHuduContactMappingRowMock).not.toHaveBeenCalled();
  });

  it('confirms a link on a contact in the portfolio', async () => {
    scope.narrowed = true;
    scope.contacts = ['contact-1'];
    getHuduContactMappingByIdMock.mockResolvedValue({ id: 'map-1', alga_entity_id: 'contact-1' });

    const { confirmHuduContactMapping } = await contactActions();
    const result = await confirmHuduContactMapping({ mappingId: 'map-1' });

    expect(result).toEqual({ success: true, data: { confirmed: 1 } });
  });

  it('refuses to resolve a conflict on a contact outside the portfolio', async () => {
    scope.narrowed = true;
    scope.contacts = [];
    getHuduContactMappingByIdMock.mockResolvedValue({
      id: 'map-1',
      alga_entity_id: 'contact-1',
      metadata: { conflict: true },
    });

    const { resolveHuduContactConflict } = await contactActions();
    const result = await resolveHuduContactConflict({ mappingId: 'map-1', winner: 'hudu' });

    expect(result.success).toBe(false);
    expect(updateHuduContactMappingMetadataMock).not.toHaveBeenCalled();
  });

  it('refuses to clear a link by mapping id when its contact is out of scope', async () => {
    scope.narrowed = true;
    scope.contacts = [];
    getHuduContactMappingByIdMock.mockResolvedValue({ id: 'map-1', alga_entity_id: 'contact-1' });

    const { clearHuduContactMapping } = await contactActions();
    const result = await clearHuduContactMapping({ mappingId: 'map-1' });

    expect(result.success).toBe(false);
    expect(clearHuduContactMappingRowMock).not.toHaveBeenCalled();
  });

  it('refuses to clear a link by contact id when that contact is out of scope', async () => {
    scope.narrowed = true;
    scope.contacts = [];

    const { clearHuduContactMapping } = await contactActions();
    const result = await clearHuduContactMapping({ contactId: 'contact-1' });

    expect(result.success).toBe(false);
    expect(clearHuduContactMappingRowMock).not.toHaveBeenCalled();
  });

  it('still refuses to link a contact whose client is out of scope', async () => {
    scope.narrowed = true;
    scope.clients = [OUT_OF_SCOPE_CLIENT];
    contactRow = { client_id: IN_SCOPE_CLIENT };

    const { setHuduContactMapping } = await contactActions();
    const result = await setHuduContactMapping({ contactId: 'contact-1', huduAssetId: 55 });

    expect(result.success).toBe(false);
    expect(setHuduContactMappingRowMock).not.toHaveBeenCalled();
  });
});

describe('kb mapping list', () => {
  it('adds no realm predicate when nothing narrows the subject', async () => {
    const { listHuduKbMappings } = await kbActions();
    await listHuduKbMappings();

    expect(getHuduKbMappingRowsMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({ scopedRealms: undefined })
    );
    expect(countHuduKbMappingRowsMock).toHaveBeenCalledWith(expect.anything(), TENANT, {
      scopedRealms: undefined,
    });
  });

  it('restricts rows and total to the portfolio’s realms', async () => {
    scope.narrowed = true;
    const { listHuduKbMappings } = await kbActions();
    await listHuduKbMappings();

    expect(getHuduKbMappingRowsMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({ scopedRealms: [IN_SCOPE_REALM] })
    );
    expect(countHuduKbMappingRowsMock).toHaveBeenCalledWith(expect.anything(), TENANT, {
      scopedRealms: [IN_SCOPE_REALM],
    });
  });
});

describe('kb mapping writes', () => {
  it('refuses to link a document into a client the caller may not act on', async () => {
    scope.narrowed = true;
    scope.clients = [IN_SCOPE_CLIENT];

    const { setHuduKbMapping } = await kbActions();
    const result = await setHuduKbMapping({
      documentId: 'doc-1',
      huduArticleId: 77,
      clientId: OUT_OF_SCOPE_CLIENT,
    });

    expect(result.success).toBe(false);
    expect(setHuduKbMappingRowMock).not.toHaveBeenCalled();
  });

  it('refuses to resolve a conflict in another client’s realm', async () => {
    scope.narrowed = true;
    getHuduKbMappingByIdMock.mockResolvedValue(conflictedKbRow(OUT_OF_SCOPE_REALM));

    const { resolveHuduKbConflict } = await kbActions();
    const result = await resolveHuduKbConflict({ mappingId: 'kb-map-1', winner: 'alga' });

    expect(result.success).toBe(false);
    expect(updateHuduKbMappingMetadataMock).not.toHaveBeenCalled();
  });

  it('resolves a conflict in the caller’s own realm', async () => {
    scope.narrowed = true;
    getHuduKbMappingByIdMock.mockResolvedValue(conflictedKbRow(IN_SCOPE_REALM));

    const { resolveHuduKbConflict } = await kbActions();
    const result = await resolveHuduKbConflict({ mappingId: 'kb-map-1', winner: 'alga' });

    expect(result.success).toBe(true);
    expect(updateHuduKbMappingMetadataMock).toHaveBeenCalled();
  });

  it('keeps the central KB in scope for everyone who may administer the sync', async () => {
    scope.narrowed = true;
    getHuduKbMappingByIdMock.mockResolvedValue(conflictedKbRow('global'));

    const { resolveHuduKbConflict } = await kbActions();
    const result = await resolveHuduKbConflict({ mappingId: 'kb-map-1', winner: 'alga' });

    expect(result.success).toBe(true);
  });

  it('refuses to clear a link by document id when its realm is out of scope', async () => {
    scope.narrowed = true;
    getHuduKbMappingRealmsForDocumentsMock.mockResolvedValue(
      new Map([['doc-1', OUT_OF_SCOPE_REALM]])
    );

    const { clearHuduKbMapping } = await kbActions();
    const result = await clearHuduKbMapping({ documentId: 'doc-1' });

    expect(result.success).toBe(false);
    expect(clearHuduKbMappingRowMock).not.toHaveBeenCalled();
  });

  it('clears a link by mapping id in the caller’s own realm', async () => {
    scope.narrowed = true;
    getHuduKbMappingByIdMock.mockResolvedValue(conflictedKbRow(IN_SCOPE_REALM));

    const { clearHuduKbMapping } = await kbActions();
    const result = await clearHuduKbMapping({ mappingId: 'kb-map-1' });

    expect(result).toEqual({ success: true, data: { cleared: 1 } });
  });
});
