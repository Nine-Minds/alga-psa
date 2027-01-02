/**
 * runHuduTenantSync — the tenant-wide import+sync engine shared by the
 * config-screen actions and the daily auto-sync job. The per-client import/sync
 * cores, the mapping enumeration and the status writer are faked; the loop,
 * summary accumulation, audit-user resolution and run-status writes are REAL.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = 'tenant-hudu-tsync';
const CLIENT_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CLIENT_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const createTenantKnexMock = vi.fn();
const getHuduCompanyMappingRowsMock = vi.fn();
const resolveHuduCredentialsMock = vi.fn();
const importUnmatchedCoreMock = vi.fn();
const syncCoreMock = vi.fn();
const setSyncRunStateMock = vi.fn();
const getIntegrationMock = vi.fn();
const resolveContactConfigMock = vi.fn();
const contactCoreMock = vi.fn();
const resolveKbConfigMock = vi.fn();
const kbCoreMock = vi.fn();

/** A contact/KB phase config with the phase switched off (the default). */
const disabledContactConfig = {
  settings: { enabled: false, direction: 'push', layout_ids: [], field_map: {}, deactivation: 'mirror' },
  layoutIds: [],
  baseUrl: null,
};
const disabledKbConfig = {
  settings: { enabled: false, direction: 'pull', include_central: false, include_drafts: false, push_unmapped: false },
  baseUrl: null,
};

// users-table lookup for the audit-user resolver
let internalUsers: Array<{ user_id: string }> = [];
let anyUsers: Array<{ user_id: string }> = [];
const knexMock = vi.fn((_table: string) => {
  const qb: Record<string, any> = {};
  let filteredInternal = false;
  qb.where = vi.fn((arg: Record<string, unknown>) => {
    if (arg && (arg as any).user_type === 'internal') filteredInternal = true;
    return qb;
  });
  qb.orderBy = vi.fn(() => qb);
  qb.first = vi.fn(async () => (filteredInternal ? internalUsers[0] : anyUsers[0]));
  return qb;
});

vi.mock('server/src/lib/db', () => ({ createTenantKnex: createTenantKnexMock }));
vi.mock('@ee/lib/integrations/hudu/secrets', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@ee/lib/integrations/hudu/secrets')),
  resolveHuduCredentials: resolveHuduCredentialsMock,
}));
vi.mock('@ee/lib/integrations/hudu/companyMapping', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getHuduCompanyMappingRows: getHuduCompanyMappingRowsMock,
}));
vi.mock('@ee/lib/integrations/hudu/assetImportCore', () => ({
  importUnmatchedHuduAssetsCore: importUnmatchedCoreMock,
}));
vi.mock('@ee/lib/integrations/hudu/assetSyncCore', () => ({
  syncHuduClientAssetsCore: syncCoreMock,
}));
vi.mock('@ee/lib/integrations/hudu/contactSyncCore', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  resolveContactSyncConfig: resolveContactConfigMock,
  syncHuduClientContactsCore: contactCoreMock,
}));
vi.mock('@ee/lib/integrations/hudu/kbSyncCore', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  resolveKbSyncConfig: resolveKbConfigMock,
  syncHuduKbRealmCore: kbCoreMock,
}));
vi.mock('@ee/lib/integrations/hudu/huduIntegrationRepository', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  setHuduSyncRunState: setSyncRunStateMock,
  getHuduIntegration: getIntegrationMock,
}));

async function loadTenantSync() {
  return import('@ee/lib/integrations/hudu/tenantSync');
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveHuduCredentialsMock.mockResolvedValue({ baseUrl: 'https://hudu.example.test', apiKey: 'fixture-key' });
  internalUsers = [{ user_id: 'audit-user' }];
  anyUsers = [{ user_id: 'audit-user' }];
  createTenantKnexMock.mockResolvedValue({ knex: knexMock, tenant: TENANT });
  getHuduCompanyMappingRowsMock.mockResolvedValue([
    { alga_entity_id: CLIENT_A, external_entity_id: '7' },
    { alga_entity_id: CLIENT_B, external_entity_id: '8' },
  ]);
  importUnmatchedCoreMock.mockResolvedValue({
    success: true,
    data: { created: 2, skipped: 1, failed: [] },
  });
  syncCoreMock.mockResolvedValue({ state: 'ok', updated: 1, unchanged: 0, stale: 0, rmmSkipped: 0, syncedAt: 'x' });
  setSyncRunStateMock.mockResolvedValue(true);
  getIntegrationMock.mockResolvedValue({ tenant: TENANT, settings: {} });
  resolveContactConfigMock.mockResolvedValue(disabledContactConfig);
  resolveKbConfigMock.mockResolvedValue(disabledKbConfig);
  contactCoreMock.mockResolvedValue({
    state: 'ok',
    syncedAt: 'x',
    created: 1,
    updated: 2,
    pushedCreated: 3,
    pushedUpdated: 0,
    skipped: 0,
    entraSkipped: 1,
    stale: 1,
    conflicts: 1,
    failed: 0,
  });
  kbCoreMock.mockResolvedValue({
    state: 'ok',
    syncedAt: 'x',
    created: 2,
    updated: 0,
    pushedCreated: 0,
    pushedUpdated: 1,
    skipped: 0,
    stale: 0,
    conflicts: 0,
    failed: 0,
  });
});

describe('runHuduTenantSync', () => {
  it('records a credential failure before loading mappings or phase settings', async () => {
    const { HuduCredentialsError } = await import('@ee/lib/integrations/hudu/secrets');
    const { runHuduTenantSync } = await loadTenantSync();
    const error = new HuduCredentialsError('Reconnect Hudu with the instance URL and a new API key.');
    resolveHuduCredentialsMock.mockRejectedValueOnce(error);

    await expect(runHuduTenantSync(TENANT, { importNew: true })).rejects.toBe(error);
    expect(resolveHuduCredentialsMock).toHaveBeenCalledWith(TENANT, knexMock, expect.any(Object));
    expect(getHuduCompanyMappingRowsMock).not.toHaveBeenCalled();
    expect(resolveContactConfigMock).not.toHaveBeenCalled();
    expect(resolveKbConfigMock).not.toHaveBeenCalled();
    expect(setSyncRunStateMock).toHaveBeenCalledExactlyOnceWith(knexMock, TENANT, {
      status: 'error', error: error.message,
    }, expect.any(Object));
  });

  it('stops before loading mappings when the connection is replaced before the startup write', async () => {
    const { runHuduTenantSync } = await loadTenantSync();
    setSyncRunStateMock.mockResolvedValueOnce(false);

    await expect(runHuduTenantSync(TENANT, { importNew: true, actorUserId: 'clicker' }))
      .rejects.toThrow(/Hudu connection changed/);
    expect(getHuduCompanyMappingRowsMock).not.toHaveBeenCalled();
    expect(setSyncRunStateMock).toHaveBeenCalledTimes(1);
  });

  it('does not report a thrown phase failure against a replacement connection', async () => {
    const { runHuduTenantSync } = await loadTenantSync();
    getHuduCompanyMappingRowsMock.mockRejectedValueOnce(new Error('Fixture error'));
    setSyncRunStateMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(runHuduTenantSync(TENANT, { importNew: false, actorUserId: 'clicker' }))
      .rejects.toThrow(/Hudu connection changed/);
    expect(setSyncRunStateMock.mock.calls.map((call) => call[2].status)).toEqual(['syncing', 'error']);
    expect(setSyncRunStateMock.mock.calls[0][3]).toBe(setSyncRunStateMock.mock.calls[1][3]);
  });

  it('imports + syncs every mapped client and accumulates the summary', async () => {
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: true, actorUserId: 'clicker' });

    // import + sync called once per mapped client, with the supplied actor
    expect(importUnmatchedCoreMock).toHaveBeenCalledTimes(2);
    expect(importUnmatchedCoreMock).toHaveBeenCalledWith(TENANT, 'clicker', CLIENT_A, {
      connectionVersion: expect.any(String), huduCompanyId: '7',
    });
    expect(syncCoreMock).toHaveBeenCalledTimes(2);
    expect(syncCoreMock).toHaveBeenCalledWith(TENANT, 'clicker', CLIENT_B, expect.any(String));

    expect(summary).toMatchObject({
      sync_type: 'import',
      clients: 2,
      items_created: 4, // 2 per client
      items_updated: 2, // 1 per client
      items_skipped: 2, // 1 per client
      items_failed: 0,
      errors: [],
    });

    // status: syncing first, then completed with the summary + a timestamp
    expect(setSyncRunStateMock).toHaveBeenCalledWith(knexMock, TENANT, { status: 'syncing' }, expect.any(Object));
    const last = setSyncRunStateMock.mock.calls.at(-1)?.[2];
    expect(last).toMatchObject({ status: 'completed', error: null });
    expect(last.lastFullSyncAt).toEqual(expect.any(String));
  });

  it('refresh-only (importNew=false) never calls the import core', async () => {
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: false, actorUserId: 'clicker' });

    expect(importUnmatchedCoreMock).not.toHaveBeenCalled();
    expect(syncCoreMock).toHaveBeenCalledTimes(2);
    expect(summary.sync_type).toBe('sync');
    expect(summary.items_updated).toBe(2);
  });

  it('records per-client errors without aborting and still completes', async () => {
    importUnmatchedCoreMock
      .mockResolvedValueOnce({ success: false, error: 'rate limited', code: 'rate_limited', partial: { created: 1, skipped: 0, failed: [] } })
      .mockResolvedValueOnce({ success: true, data: { created: 3, skipped: 0, failed: [] } });
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: true, actorUserId: 'clicker' });

    expect(summary.items_created).toBe(4); // 1 partial + 3
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain('rate limited');
    // The run still finishes (errors are reported in sync_error, status completed).
    const last = setSyncRunStateMock.mock.calls.at(-1)?.[2];
    expect(last.status).toBe('completed');
    expect(last.error).toContain('rate limited');
  });

  it('resolves the audit user (first internal user) when none is supplied', async () => {
    const { runHuduTenantSync } = await loadTenantSync();

    await runHuduTenantSync(TENANT, { importNew: true });

    expect(importUnmatchedCoreMock).toHaveBeenCalledWith(TENANT, 'audit-user', CLIENT_A, {
      connectionVersion: expect.any(String), huduCompanyId: '7',
    });
  });

  it('fails closed when the tenant has no user to attribute writes to', async () => {
    internalUsers = [];
    anyUsers = [];
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: true });

    expect(importUnmatchedCoreMock).not.toHaveBeenCalled();
    expect(summary.errors[0]).toMatch(/No tenant user/);
    const last = setSyncRunStateMock.mock.calls.at(-1)?.[2];
    expect(last.status).toBe('error');
  });
});

describe('runHuduTenantSync: Phase 3 contact + KB phases', () => {
  it('runs neither phase while both settings blocks are disabled', async () => {
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: false, actorUserId: 'clicker' });

    expect(contactCoreMock).not.toHaveBeenCalled();
    expect(kbCoreMock).not.toHaveBeenCalled();
    // Absent (not zeroed) counters: the UI distinguishes "did not run".
    expect(summary.contacts).toBeUndefined();
    expect(summary.kb).toBeUndefined();
  });

  it('runs the contact phase per client and accumulates its counters', async () => {
    resolveContactConfigMock.mockResolvedValue({
      settings: { ...disabledContactConfig.settings, enabled: true, layout_ids: [21] },
      layoutIds: [21],
      baseUrl: null,
    });
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: false, actorUserId: 'clicker' });

    expect(contactCoreMock).toHaveBeenCalledTimes(2);
    expect(contactCoreMock).toHaveBeenCalledWith(TENANT, 'clicker', CLIENT_A, {
      config: expect.objectContaining({ layoutIds: [21] }),
    });
    expect(summary.contacts).toMatchObject({
      created: 2,
      updated: 4,
      pushedCreated: 6,
      entraSkipped: 2,
      conflicts: 2,
      // Contact staleness is counted in the CONTACT phase and nowhere else.
      stale: 2,
    });
    // `stale` at the top level is the ASSET phase's own number. Adding the
    // contact (and KB) phases into it made one field a cross-phase total that
    // whichever phase ran last silently overwrote.
    expect(summary.stale).toBe(0);
  });

  it('keeps the asset stale count when only the contact phase runs', async () => {
    resolveContactConfigMock.mockResolvedValue({
      settings: { ...disabledContactConfig.settings, enabled: true, layout_ids: [21] },
      layoutIds: [21],
      baseUrl: null,
    });
    // What the last full asset run left behind.
    getIntegrationMock.mockResolvedValue({
      tenant: TENANT,
      settings: {
        last_sync: {
          sync_type: 'sync',
          items_created: 7,
          items_updated: 9,
          items_skipped: 3,
          items_failed: 1,
          stale: 12,
        },
      },
    });
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, {
      importNew: false,
      actorUserId: 'clicker',
      phases: { assets: false, contacts: true, kb: false },
    });

    expect(summary.items_created).toBe(7);
    expect(summary.stale).toBe(12);
  });

  it('reports the per-record problems the contact phase found', async () => {
    resolveContactConfigMock.mockResolvedValue({
      settings: { ...disabledContactConfig.settings, enabled: true, layout_ids: [21] },
      layoutIds: [21],
      baseUrl: null,
    });
    contactCoreMock.mockResolvedValue({
      state: 'ok',
      syncedAt: 'x',
      created: 0,
      updated: 0,
      pushedCreated: 0,
      pushedUpdated: 0,
      skipped: 0,
      entraSkipped: 0,
      stale: 0,
      conflicts: 0,
      failed: 1,
      issues: ['Hudu person "Sarah Chen" (sarah@example.com): that email already belongs to …'],
    });
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: false, actorUserId: 'clicker' });

    // "1 failed" on its own is not a diagnosis: the admin needs the record.
    expect(summary.errors).toEqual([
      `${CLIENT_A} contacts: Hudu person "Sarah Chen" (sarah@example.com): that email already belongs to …`,
      `${CLIENT_B} contacts: Hudu person "Sarah Chen" (sarah@example.com): that email already belongs to …`,
    ]);
  });

  it('caps the per-record problems one run writes into the stored summary', async () => {
    resolveContactConfigMock.mockResolvedValue({
      settings: { ...disabledContactConfig.settings, enabled: true, layout_ids: [21] },
      layoutIds: [21],
      baseUrl: null,
    });
    contactCoreMock.mockResolvedValue({
      state: 'ok',
      syncedAt: 'x',
      created: 0,
      updated: 0,
      pushedCreated: 0,
      pushedUpdated: 0,
      skipped: 0,
      entraSkipped: 0,
      stale: 0,
      conflicts: 0,
      failed: 15,
      issues: Array.from({ length: 15 }, (_unused, index) => `problem ${index}`),
    });
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: false, actorUserId: 'clicker' });

    // 15 per client × 2 clients, budget 20: the blob stays a readable size.
    expect(summary.errors).toHaveLength(20);
    expect(summary.errors.at(-1)).toContain('further record problems are in the server log');
  });

  it('skips the contact phase when it is enabled but no layout is designated', async () => {
    resolveContactConfigMock.mockResolvedValue({
      settings: { ...disabledContactConfig.settings, enabled: true },
      layoutIds: [],
      baseUrl: null,
    });
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: false, actorUserId: 'clicker' });

    expect(contactCoreMock).not.toHaveBeenCalled();
    expect(summary.contacts).toBeUndefined();
  });

  it('runs the KB phase per client, plus once for the central KB when opted in', async () => {
    resolveKbConfigMock.mockResolvedValue({
      settings: { ...disabledKbConfig.settings, enabled: true, include_central: true },
      baseUrl: null,
    });
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: false, actorUserId: 'clicker' });

    expect(kbCoreMock).toHaveBeenCalledTimes(3); // 2 clients + the central realm
    expect(kbCoreMock).toHaveBeenLastCalledWith(TENANT, 'clicker', null, expect.anything());
    expect(summary.kb).toMatchObject({ created: 6, pushedUpdated: 3 });
  });

  it('does not touch the central KB when include_central is off', async () => {
    resolveKbConfigMock.mockResolvedValue({
      settings: { ...disabledKbConfig.settings, enabled: true },
      baseUrl: null,
    });
    const { runHuduTenantSync } = await loadTenantSync();

    await runHuduTenantSync(TENANT, { importNew: false, actorUserId: 'clicker' });

    expect(kbCoreMock).toHaveBeenCalledTimes(2);
    expect(kbCoreMock.mock.calls.every((call) => call[2] !== null)).toBe(true);
  });

  it('records a phase error per client without aborting the run', async () => {
    resolveContactConfigMock.mockResolvedValue({
      settings: { ...disabledContactConfig.settings, enabled: true, layout_ids: [21] },
      layoutIds: [21],
      baseUrl: null,
    });
    contactCoreMock
      .mockResolvedValueOnce({ state: 'error', error: 'Hudu rate limit exceeded (429).' })
      .mockResolvedValueOnce({
        state: 'ok',
        syncedAt: 'x',
        created: 1,
        updated: 0,
        pushedCreated: 0,
        pushedUpdated: 0,
        skipped: 0,
        entraSkipped: 0,
        stale: 0,
        conflicts: 0,
        failed: 0,
      });
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: false, actorUserId: 'clicker' });

    expect(summary.errors.some((error) => error.includes('contacts:'))).toBe(true);
    expect(summary.contacts).toMatchObject({ created: 1 });
    expect(setSyncRunStateMock.mock.calls.at(-1)?.[2].status).toBe('completed');
  });

  it('the phases option runs contacts alone, leaving assets untouched', async () => {
    resolveContactConfigMock.mockResolvedValue({
      settings: { ...disabledContactConfig.settings, enabled: true, layout_ids: [21] },
      layoutIds: [21],
      baseUrl: null,
    });
    const { runHuduTenantSync } = await loadTenantSync();

    await runHuduTenantSync(TENANT, {
      importNew: true,
      actorUserId: 'clicker',
      phases: { assets: false, contacts: true, kb: false },
    });

    expect(importUnmatchedCoreMock).not.toHaveBeenCalled();
    expect(syncCoreMock).not.toHaveBeenCalled();
    expect(contactCoreMock).toHaveBeenCalledTimes(2);
    // The KB config is not even read when the phase is switched off.
    expect(resolveKbConfigMock).not.toHaveBeenCalled();
  });
});

describe('runHuduTenantSync: a phase-scoped run never rewrites another phase', () => {
  /** What the last full (asset) run left in settings.last_sync. */
  const storedAssetRun = {
    sync_type: 'import' as const,
    started_at: '2026-12-04T09:00:00.000Z',
    completed_at: '2026-12-04T09:05:00.000Z',
    clients: 2,
    items_created: 31,
    items_updated: 7,
    items_skipped: 4,
    items_failed: 1,
    stale: 2,
    errors: [],
    kb: {
      created: 9,
      updated: 1,
      pushedCreated: 0,
      pushedUpdated: 0,
      skipped: 0,
      stale: 0,
      conflicts: 0,
      failed: 0,
    },
  };

  beforeEach(() => {
    getIntegrationMock.mockResolvedValue({ tenant: TENANT, settings: { last_sync: storedAssetRun } });
    resolveContactConfigMock.mockResolvedValue({
      settings: { ...disabledContactConfig.settings, enabled: true, layout_ids: [21] },
      layoutIds: [21],
      baseUrl: null,
    });
  });

  it('keeps the asset counters (and last_full_sync_at) of the last asset run', async () => {
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, {
      importNew: false,
      actorUserId: 'clicker',
      phases: { assets: false, contacts: true, kb: false },
    });

    // The asset phase did not run, so its numbers are the stored ones — not the
    // zeroes this run produced, which is what the automation card used to show.
    expect(summary).toMatchObject({
      items_created: 31,
      items_updated: 7,
      items_skipped: 4,
      items_failed: 1,
      phases: { assets: false, contacts: true, kb: false },
    });
    expect(summary.contacts).toMatchObject({ created: 2 });
    // ...and the KB phase, also scoped out, keeps its own last numbers.
    expect(summary.kb).toMatchObject({ created: 9 });

    // last_full_sync_at is the ASSET run's timestamp: a contacts-only run must
    // not move it.
    const last = setSyncRunStateMock.mock.calls.at(-1)?.[2];
    expect(last.status).toBe('completed');
    expect(last.lastFullSyncAt).toBeUndefined();
  });

  it('a full run stamps last_full_sync_at and reports every phase it ran', async () => {
    const { runHuduTenantSync } = await loadTenantSync();

    const summary = await runHuduTenantSync(TENANT, { importNew: true, actorUserId: 'clicker' });

    expect(summary).toMatchObject({
      items_created: 4,
      phases: { assets: true, contacts: true, kb: false },
    });
    // A full run has nothing to carry forward, so the stored blob is not read.
    expect(getIntegrationMock).toHaveBeenCalledExactlyOnceWith(knexMock, TENANT);
    expect(setSyncRunStateMock.mock.calls.at(-1)?.[2].lastFullSyncAt).toEqual(expect.any(String));
  });
});
