import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  user: { user_id: 'u1', user_type: 'internal' } as any,
  granted: new Set<string>(),
  tier: vi.fn(async () => undefined),
  integration: { tenant: 't1', integration_id: 'i1', host: 'https://acme.salesbuildr.com', is_active: true, settings: { stock: { enabled: true, mode: 'total', locationIds: ['loc'], locationMap: { loc: 'x' } } }, last_results: { stock: { pushed: 3 }, client: { outcome: 'ok' } } } as any,
  listRecords: vi.fn(async () => ({ rows: [{ algaId: 'a', stockIssue: 'no_cost' }], total: 1 })),
  decide: vi.fn(async () => undefined),
  confirm: vi.fn(async () => ({ confirmed: 0, remaining: false })),
  save: vi.fn(async () => undefined),
  build: vi.fn(),
  permits: vi.fn(async () => true),
  narrowed: false,
  scheduleJob: vi.fn(async () => ({ jobId: 'j' })),
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (handler: any) => (...args: any[]) => handler(h.user, { tenant: 't1' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (_user: any, resource: string, verb: string) => h.granted.has(`${resource}:${verb}`) }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: h.tier }));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: async () => ({ scheduleJob: h.scheduleJob }) }));
vi.mock('@alga-psa/licensing', () => ({ TierAccessError: class TierAccessError extends Error {} }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: h.createTenantKnex, resolveEffectiveTimeZone: async () => 'Europe/Berlin',
  tenantDb: () => ({ table: () => ({ pluck: async () => ['mine'] }) }),
}));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({ getTenantSecret: async () => 'the-stored-key', setTenantSecret: async () => undefined }) }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: h.permits, narrowing: async () => ({ narrowed: h.narrowed, apply: (query: any) => query }) }),
}));
vi.mock('@alga-psa/ee-salesbuildr/lib/repository', () => ({
  getSalesbuildrIntegration: async () => h.integration, isRunLive: () => false, saveSalesbuildrSettings: h.save,
  activateSalesbuildr: vi.fn(), completeSalesbuildrSetup: vi.fn(), deactivateSalesbuildr: vi.fn(), saveSalesbuildrConnection: vi.fn(),
}));
vi.mock('@alga-psa/ee-salesbuildr/lib/connection', () => ({ buildSalesbuildrClient: h.build, getSalesbuildrApiKey: async () => 'the-stored-key' }));
vi.mock('@alga-psa/ee-salesbuildr/lib/links', () => ({ countLinks: async () => ({}) }));
vi.mock('@alga-psa/ee-salesbuildr/lib/schedule', () => ({ reconcileSalesbuildrSchedules: vi.fn() }));
vi.mock('@alga-psa/ee-salesbuildr/lib/admin', () => ({
  listRecords: h.listRecords, decideRecord: h.decide, confirmSingleMatches: h.confirm, validateSettings: async (_knex: any, _tenant: any, input: any) => input,
  settingsChoices: async (_knex: any, _tenant: any, options: any) => ({ categories: [], locations: options.locations ? [{ id: 'loc', name: 'Main' }] : [] }),
  RECORD_FILTERS: ['all', 'review', 'pending', 'linked', 'attention', 'excluded'],
}));

import * as actions from '../../../../lib/actions/integrations/salesbuildrActions';
import { SalesbuildrError } from '@alga-psa/ee-salesbuildr/lib/contracts';
import { TierAccessError } from '@alga-psa/licensing';

const ID = '11111111-1111-4111-8111-111111111111';
const all = actions as unknown as Record<string, (...args: any[]) => Promise<any>>;
/** Every exported action with a valid call; a new export fails the count below until it is listed. */
const CALLS: Record<string, { permission: 'read' | 'update'; args: any[] }> = {
  getSalesbuildrStatus: { permission: 'read', args: [] },
  saveSalesbuildrConnectionAction: { permission: 'update', args: [{ host: 'https://acme.salesbuildr.com', apiKey: 'a-long-key' }] },
  testSalesbuildrConnection: { permission: 'update', args: [] },
  disconnectSalesbuildr: { permission: 'update', args: [] },
  saveSalesbuildrSettingsAction: { permission: 'update', args: [{}] },
  listSalesbuildrCategories: { permission: 'read', args: [] },
  syncSalesbuildrNow: { permission: 'update', args: [] },
  finishSalesbuildrSetup: { permission: 'update', args: [] },
  listSalesbuildrRecords: { permission: 'read', args: [{ entity: 'client' }] },
  decideSalesbuildrRecord: { permission: 'update', args: [{ entity: 'client', algaId: ID, decision: { type: 'create' } }] },
  confirmSalesbuildrMatches: { permission: 'update', args: [{ entity: 'client' }] },
  searchSalesbuildrRecords: { permission: 'update', args: [{ entity: 'client', query: 'acme' }] },
};
const grant = (...permissions: string[]) => { h.granted = new Set(permissions); };

beforeEach(() => {
  vi.clearAllMocks();
  h.user = { user_id: 'u1', user_type: 'internal' };
  h.tier.mockResolvedValue(undefined);
  h.permits.mockResolvedValue(true);
  h.narrowed = false;
  grant('system_settings:read', 'system_settings:update', 'client:read', 'contact:read', 'service:read', 'inventory:read');
});

it('covers every exported action', () => {
  expect(Object.keys(all).filter((name) => typeof all[name] === 'function').sort()).toEqual(Object.keys(CALLS).sort());
});

describe.each(Object.entries(CALLS))('%s', (name, { permission, args }) => {
  it('refuses a client portal administrator before anything is read, whatever they were granted', async () => {
    h.user = { user_id: 'c1', user_type: 'client' };
    grant('settings:update', 'system_settings:read', 'system_settings:update', 'client:read');
    expect(await all[name](...args)).toEqual({ success: false, error: 'forbidden' });
    expect(h.createTenantKnex).not.toHaveBeenCalled();
  });

  it('refuses a tenant below Pro', async () => {
    h.tier.mockRejectedValue(new (TierAccessError as any)('integrations'));
    expect(await all[name](...args)).toEqual({ success: false, error: 'tier' });
    expect(h.createTenantKnex).not.toHaveBeenCalled();
  });

  it(`refuses a user without system_settings:${permission}`, async () => {
    grant('settings:update', permission === 'update' ? 'system_settings:read' : 'system_settings:update', 'client:read');
    expect(await all[name](...args)).toEqual({ success: false, error: 'forbidden' });
    expect(h.createTenantKnex).not.toHaveBeenCalled();
  });
});

describe('mapping rows', () => {
  it.each([['client', 'client:read'], ['contact', 'contact:read'], ['service', 'service:read']])('needs %s read permission for its rows', async (entity, permission) => {
    h.granted.delete(permission);
    for (const [name, args] of [
      ['listSalesbuildrRecords', [{ entity }]], ['confirmSalesbuildrMatches', [{ entity }]], ['searchSalesbuildrRecords', [{ entity, query: 'acme' }]],
      ['decideSalesbuildrRecord', [{ entity, algaId: ID, decision: { type: 'exclude' } }]],
    ] as const) expect(await all[name](...args)).toEqual({ success: false, error: 'forbidden' });
    expect([h.listRecords, h.confirm, h.decide, h.build].some((mock) => mock.mock.calls.length > 0)).toBe(false);
  });

  it('limits lists and bulk confirmation to the clients in scope, and refuses a decision outside it', async () => {
    h.narrowed = true;
    await all.listSalesbuildrRecords({ entity: 'client' });
    expect(h.listRecords.mock.calls[0][3]).toMatchObject({ onlyIds: ['mine'] });
    await all.confirmSalesbuildrMatches({ entity: 'contact' });
    expect(h.confirm.mock.calls[0][3]).toEqual(['mine']);
    h.permits.mockResolvedValue(false);
    expect(await all.decideSalesbuildrRecord({ entity: 'client', algaId: ID, decision: { type: 'exclude' } })).toMatchObject({ success: false, error: 'not_found' });
    expect(h.decide).not.toHaveBeenCalled();
  });
});

describe('what a response reveals', () => {
  it('never includes the key, and hides stock without inventory read', async () => {
    const full = await all.getSalesbuildrStatus();
    expect(JSON.stringify(full)).not.toContain('the-stored-key');
    expect(full.data).toMatchObject({ canSeeStock: true, timeZone: 'Europe/Berlin', results: { stock: { pushed: 3 } } });
    h.granted.delete('inventory:read');
    const limited = await all.getSalesbuildrStatus();
    expect(limited.data).toMatchObject({ canSeeStock: false, choices: { locations: [] }, settings: { stock: { locationIds: null, locationMap: {} } } });
    expect(limited.data.results.stock).toBeUndefined();
    expect((await all.listSalesbuildrRecords({ entity: 'service' })).data.rows[0].stockIssue).toBeNull();
  });

  it('keeps stock settings a user cannot see when that user saves', async () => {
    h.granted.delete('inventory:read');
    await all.saveSalesbuildrSettingsAction({ intervalMinutes: 5, stock: { enabled: false } });
    expect(h.save.mock.calls[0][2].stock).toEqual(h.integration.settings.stock);
  });

  it('returns a code and Salesbuildr\'s short reason, and hides an unexpected error', async () => {
    h.build.mockRejectedValueOnce(new SalesbuildrError('unauthorized', 'Unauthorized', { status: 401, vendorDetail: 'Unauthorized' }));
    expect(await all.listSalesbuildrCategories()).toEqual({ success: false, error: 'unauthorized', detail: 'Unauthorized' });
    h.build.mockRejectedValueOnce(new SalesbuildrError('rate_limited', 'Salesbuildr is limiting requests.', { status: 429 }));
    expect(await all.listSalesbuildrCategories()).toEqual({ success: false, error: 'rate_limited' });
    h.build.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.1'));
    expect(await all.listSalesbuildrCategories()).toEqual({ success: false, error: 'internal' });
  });
});

it('queues "Sync now" for the worker instead of running it', async () => {
  expect(await all.syncSalesbuildrNow()).toEqual({ success: true, data: { queued: true } });
  expect(h.scheduleJob).toHaveBeenCalledWith('salesbuildr-sync', { tenantId: 't1', integrationId: 'i1', trigger: 'manual' });
});
