import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  user: { user_id: 'u1', user_type: 'internal' } as any,
  granted: new Set<string>(),
  tier: vi.fn(async () => undefined),
  integration: { tenant: 't1', integration_id: 'i1', host: 'https://acme.salesbuildr.com', is_active: true, settings: {
    stock: { enabled: true, mode: 'total', locationIds: ['loc'], locationMap: { loc: 'x' } },
    intake: { enabled: true, userId: 'owner', since: 'S' }, opportunities: { enabled: false, userId: null, since: null, createInAlgaPsa: true, stageMap: { qualified: 'st_1' } },
  }, last_results: { stock: { pushed: 3 }, client: { outcome: 'ok' } } } as any,
  listRecords: vi.fn(async () => ({ rows: [{ algaId: 'a', stockIssue: 'no_cost' }], total: 1 })),
  decide: vi.fn(async () => undefined),
  confirm: vi.fn(async () => ({ confirmed: 0, remaining: false })),
  save: vi.fn(async () => undefined),
  build: vi.fn(),
  permits: vi.fn(async () => true),
  narrowed: false,
  scheduleJob: vi.fn(async () => ({ jobId: 'j' })),
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  secrets: {} as Record<string, string | null>,
  owner: null as any,
  validate: vi.fn(async (_knex: any, _tenant: any, input: any, author: any) => {
    for (const feature of ['intake', 'opportunities']) {
      if (!input[feature]?.enabled) continue;
      const before = author.current[feature];
      input[feature].userId = before.enabled && await author.keeps(feature, input) ? before.userId : author.userId;
    }
    return input;
  }),
  stuck: vi.fn(async () => ({ total: 0, names: [] as string[] })),
  retryStuck: vi.fn(async () => 1),
  isRunLive: vi.fn(() => false),
  clearWebhook: vi.fn(async () => undefined),
  savedHost: vi.fn(async () => undefined),
  retry: vi.fn(async () => true),
  ignore: vi.fn(async () => true),
  visibleOrders: vi.fn(async (): Promise<string[] | null> => null),
  listOrders: vi.fn(async () => ({ rows: [], total: 0 })),
  link: { alga_entity_id: 'opp' } as any,
  getConflict: vi.fn(async () => ({ linkId: 'l' })),
  resolve: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (handler: any) => (...args: any[]) => handler(h.user, { tenant: 't1' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (user: any, resource: string, verb: string) => (user.granted ?? h.granted).has(`${resource}:${verb}`) }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: h.tier }));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: async () => ({ scheduleJob: h.scheduleJob }) }));
vi.mock('@alga-psa/billing/services', async () => ({
  // The real list: what the settings ask for must be what the import checks.
  orderedQuotePermissions: (await vi.importActual<typeof import('@alga-psa/billing/services')>('@alga-psa/billing/services')).orderedQuotePermissions,
}));
vi.mock('@alga-psa/licensing', () => ({ TierAccessError: class TierAccessError extends Error {} }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: h.createTenantKnex, resolveEffectiveTimeZone: async () => 'Europe/Berlin',
  tenantDb: () => ({ table: () => {
    const query: any = { pluck: async () => ['mine'], first: async () => ({ client_id: 'client' }) };
    query.where = query.whereIn = query.whereILike = query.limit = () => query;
    return query;
  } }),
  getUserWithRoles: async () => h.owner, withTransaction: async (_knex: any, work: any) => work({}),
}));
vi.mock('@alga-psa/integrations/utils/email/webhookHelpers', () => ({ getWebhookBaseUrl: () => 'https://psa.example.com' }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({ getTenantSecret: async (_tenant: string, name: string) => h.secrets[name] ?? null, setTenantSecret: async (_tenant: string, name: string, value: string | null) => { h.secrets[name] = value; } }) }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: h.permits, narrowing: async () => ({ narrowed: h.narrowed, apply: (query: any) => query }) }),
}));
vi.mock('@alga-psa/ee-salesbuildr/lib/repository', () => ({
  getSalesbuildrIntegration: async () => h.integration, isRunLive: h.isRunLive, saveSalesbuildrSettings: h.save, clearSalesbuildrWebhookState: h.clearWebhook,
  activateSalesbuildr: vi.fn(), completeSalesbuildrSetup: vi.fn(), deactivateSalesbuildr: vi.fn(), saveSalesbuildrConnection: h.savedHost,
}));
vi.mock('@alga-psa/ee-salesbuildr/lib/connection', () => ({ buildSalesbuildrClient: h.build, getSalesbuildrApiKey: async () => 'the-stored-key' }));
vi.mock('@alga-psa/ee-salesbuildr/lib/links', () => ({ countLinks: async () => ({}), linkQuery: () => ({ where: () => ({ first: async () => h.link }) }) }));
vi.mock('@alga-psa/ee-salesbuildr/lib/inbound', () => ({
  ignoreInbound: h.ignore, retryInbound: h.retry, listOrders: h.listOrders, orderSummary: async () => ({ imported: 1 }), stuckOpportunities: h.stuck, retryStuckOpportunities: h.retryStuck, seenStages: async () => [{ id: 'st_1', name: 'Old name' }],
}));
vi.mock('../../../../lib/integrations/salesbuildr/orderScope', () => ({ visibleOrderIds: h.visibleOrders }));
vi.mock('@alga-psa/ee-salesbuildr/lib/schedule', () => ({ reconcileSalesbuildrSchedules: vi.fn() }));
vi.mock('@alga-psa/ee-salesbuildr/lib/admin', () => ({
  listRecords: h.listRecords, decideRecord: h.decide, confirmSingleMatches: h.confirm, validateSettings: h.validate,
  getOpportunityConflict: h.getConflict, resolveOpportunityConflict: h.resolve,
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
  listSalesbuildrStages: { permission: 'read', args: [] },
  getSalesbuildrWebhookSecret: { permission: 'update', args: [] },
  listSalesbuildrOrders: { permission: 'read', args: [{}] },
  retrySalesbuildrOrder: { permission: 'update', args: [{ externalId: 'quo_1' }] },
  ignoreSalesbuildrOrder: { permission: 'update', args: [{ externalId: 'quo_1' }] },
  retrySalesbuildrOpportunities: { permission: 'update', args: [] },
  getSalesbuildrOpportunityConflict: { permission: 'read', args: [{ linkId: ID }] },
  resolveSalesbuildrOpportunityConflict: { permission: 'update', args: [{ linkId: ID, choices: { value: 'alga' }, seen: { value: 'a|b' } }] },
};
const INTAKE = ['billing:create', 'billing:update', 'billing:read', 'opportunities:update'];
const grant = (...permissions: string[]) => { h.granted = new Set(permissions); };

beforeEach(() => {
  vi.clearAllMocks();
  h.user = { user_id: 'u1', user_type: 'internal' };
  h.tier.mockResolvedValue(undefined);
  h.permits.mockResolvedValue(true);
  h.narrowed = false;
  h.secrets = { salesbuildr_api_key: 'the-stored-key', salesbuildr_webhook_secret: 'the-webhook-secret' };
  h.owner = { user_id: 'owner', user_type: 'internal', first_name: 'Alice', last_name: 'Liddell', is_inactive: false, granted: new Set(INTAKE) };
  h.isRunLive.mockReturnValue(false);
  h.retry.mockResolvedValue(true);
  grant(
    'system_settings:read', 'system_settings:update', 'client:read', 'contact:read', 'service:read', 'inventory:read',
    'billing:read', 'opportunities:read', 'opportunities:update',
  );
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
  it.each([['client', 'client:read'], ['contact', 'contact:read'], ['service', 'service:read'], ['opportunity', 'opportunities:read']])('needs %s read permission for its rows', async (entity, permission) => {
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
    await all.listSalesbuildrRecords({ entity: 'opportunity' });
    expect(h.listRecords.mock.calls[1][3]).toMatchObject({ onlyIds: ['mine'] });
    h.permits.mockResolvedValue(false);
    for (const entity of ['client', 'opportunity']) {
      expect(await all.decideSalesbuildrRecord({ entity, algaId: ID, decision: { type: 'exclude' } })).toMatchObject({ success: false, error: 'not_found' });
    }
    expect(h.permits).toHaveBeenLastCalledWith('client', 'client');
    expect(h.decide).not.toHaveBeenCalled();
  });
});

describe('what a response reveals', () => {
  it('never includes the key, and hides stock without inventory read', async () => {
    const full = await all.getSalesbuildrStatus();
    expect(JSON.stringify(full)).not.toMatch(/the-stored-key|the-webhook-secret/);
    expect(full.data).toMatchObject({ canSeeStock: true, timeZone: 'Europe/Berlin', results: { stock: { pushed: 3 } } });
    h.granted.delete('inventory:read');
    const limited = await all.getSalesbuildrStatus();
    expect(limited.data).toMatchObject({ canSeeStock: false, choices: { locations: [] }, settings: { stock: { locationIds: null, locationMap: {} } } });
    expect(limited.data.results.stock).toBeUndefined();
    expect((await all.listSalesbuildrRecords({ entity: 'service' })).data.rows[0].stockIssue).toBeNull();
  });

  it('keeps stock settings a user cannot see when that user saves', async () => {
    h.granted.delete('inventory:read');
    await all.saveSalesbuildrSettingsAction({ ...h.integration.settings, stock: { enabled: false } });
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

describe('webhook secret', () => {
  it('shows the address and that a secret exists, creates one once, and replaces it only when asked', async () => {
    expect((await all.getSalesbuildrStatus()).data.webhook).toMatchObject({
      enabled: true, url: 'https://psa.example.com/api/webhooks/salesbuildr?tenant=t1', header: 'x-alga-webhook-secret',
    });
    expect((await all.getSalesbuildrWebhookSecret()).data.secret).toBe('the-webhook-secret');
    expect(h.clearWebhook).not.toHaveBeenCalled();
    const replaced = (await all.getSalesbuildrWebhookSecret({ replace: true })).data.secret;
    expect(replaced).toMatch(/^[0-9a-f]{64}$/);
    expect(h.secrets.salesbuildr_webhook_secret).toBe(replaced);
    expect(h.clearWebhook).toHaveBeenCalledTimes(1);
  });

  it('is deleted on disconnect and when the account changes, and kept when only the key changes', async () => {
    h.createTenantKnex.mockResolvedValue({ knex: { transaction: async (work: any) => work({ raw: async () => undefined }) } } as any);
    await all.saveSalesbuildrConnectionAction({ host: 'https://acme.salesbuildr.com', apiKey: 'another-key' });
    expect(h.secrets.salesbuildr_webhook_secret).toBe('the-webhook-secret');
    await all.saveSalesbuildrConnectionAction({ host: 'https://other.salesbuildr.com', apiKey: 'another-key' });
    expect(h.secrets.salesbuildr_webhook_secret).toBeNull();
    h.secrets.salesbuildr_webhook_secret = 'again';
    await all.disconnectSalesbuildr();
    expect(h.secrets.salesbuildr_webhook_secret).toBeNull();
  });
});

it('names opportunities AlgaPSA gave up on, but not to a user limited to some clients, and reads them again on request', async () => {
  const { opportunities } = h.integration.settings;
  h.stuck.mockResolvedValue({ total: 1, names: ['Tea party'] });
  try {
    expect((await all.getSalesbuildrStatus()).data.stuckOpportunities.total).toBe(0);
    h.integration.settings.opportunities = { ...opportunities, enabled: true };
    expect((await all.getSalesbuildrStatus()).data.stuckOpportunities).toEqual({ total: 1, names: ['Tea party'] });
    h.narrowed = true;
    expect((await all.getSalesbuildrStatus()).data.stuckOpportunities).toEqual({ total: 1, names: [] });
  } finally {
    h.integration.settings.opportunities = opportunities;
  }
  expect(await all.retrySalesbuildrOpportunities()).toMatchObject({ success: true });
  expect(h.retryStuck).toHaveBeenCalledTimes(1);
  expect(h.scheduleJob).toHaveBeenCalledWith('salesbuildr-sync', { tenantId: 't1', integrationId: 'i1', trigger: 'retry' });
  h.granted.delete('opportunities:read');
  expect(await all.retrySalesbuildrOpportunities()).toEqual({ success: false, error: 'forbidden' });
});

describe('who the records belong to', () => {
  const input = () => structuredClone(h.integration.settings);

  it('keeps the user who turned the import on while that user can still do it', async () => {
    expect((await all.getSalesbuildrStatus()).data.users).toEqual({ intake: { name: 'Alice Liddell', usable: true }, opportunities: null });
    expect(await all.saveSalesbuildrSettingsAction(input())).toMatchObject({ success: true });
    expect(h.save.mock.calls[0]).toMatchObject([{}, 't1', { intake: { userId: 'owner' } }]);
  });

  it.each([['inactive', { is_inactive: true }], ['without permission', { granted: new Set(['billing:create']) }]])('hands over when that user is %s, to somebody who may do it', async (_name, patch) => {
    Object.assign(h.owner, patch);
    expect((await all.getSalesbuildrStatus()).data.users.intake).toEqual({ name: 'Alice Liddell', usable: false });
    expect(await all.saveSalesbuildrSettingsAction(input())).toEqual({ success: false, error: 'forbidden' });
    expect(h.save).not.toHaveBeenCalled();
    h.granted.add('billing:create').add('billing:update');
    expect(await all.saveSalesbuildrSettingsAction(input())).toMatchObject({ success: true });
    expect(h.save.mock.calls.at(-1)).toMatchObject([{}, 't1', { intake: { userId: 'u1' } }]);
  });

  it.each([
    ['ticket:create', { oneTimeProducts: 'ticket_materials' }], ['service:create', { createMissingProducts: true }], ['opportunities:update', {}],
  ])('hands over when the settings need %s and that user lacks it', async (permission, intake) => {
    const before = h.integration.settings.intake;
    h.owner.granted = new Set([...INTAKE, 'ticket:create', 'service:create'].filter((granted) => granted !== permission));
    grant('system_settings:read', 'system_settings:update', ...INTAKE, 'ticket:create', 'service:create');
    try {
      h.integration.settings.intake = { ...before, ...intake };
      expect((await all.getSalesbuildrStatus()).data.users.intake).toEqual({ name: 'Alice Liddell', usable: false });
      expect(await all.saveSalesbuildrSettingsAction(input())).toMatchObject({ success: true });
      expect(h.save.mock.calls.at(-1)).toMatchObject([{}, 't1', { intake: { userId: 'u1' } }]);
      h.granted.delete(permission);
      expect(await all.saveSalesbuildrSettingsAction(input())).toEqual({ success: false, error: 'forbidden' });
    } finally {
      h.integration.settings.intake = before;
    }
  });

  it('checks that user against the settings being saved, not the ones before', async () => {
    grant('system_settings:update', ...INTAKE, 'ticket:create');
    const settings = input();
    settings.intake.oneTimeProducts = 'ticket_materials';
    expect(await all.saveSalesbuildrSettingsAction(settings)).toMatchObject({ success: true });
    expect(h.save.mock.calls.at(-1)).toMatchObject([{}, 't1', { intake: { userId: 'u1' } }]);
  });

  it('needs permission to create opportunities only when they are created in AlgaPSA', async () => {
    const settings = input();
    settings.opportunities.enabled = true;
    expect(await all.saveSalesbuildrSettingsAction(settings)).toEqual({ success: false, error: 'forbidden' });
    settings.opportunities.createInAlgaPsa = false;
    expect(await all.saveSalesbuildrSettingsAction(settings)).toMatchObject({ success: true });
  });
});

describe('orders', () => {
  it('are shown and decided only with permission to read quotes', async () => {
    h.granted.delete('billing:read');
    expect((await all.getSalesbuildrStatus()).data.orders).toBeNull();
    for (const [name, args] of [['listSalesbuildrOrders', [{}]], ['retrySalesbuildrOrder', [{ externalId: 'q' }]], ['ignoreSalesbuildrOrder', [{ externalId: 'q' }]]] as const) {
      expect(await all[name](...args)).toEqual({ success: false, error: 'forbidden' });
    }
    expect([h.listOrders, h.retry, h.ignore].some((mock) => mock.mock.calls.length > 0)).toBe(false);
  });

  it('are limited to the clients in scope, and one outside it cannot be decided', async () => {
    h.visibleOrders.mockResolvedValue(['quo_1']);
    try {
      await all.listSalesbuildrOrders({});
      expect(h.listOrders.mock.calls[0]).toMatchObject([{}, { tenant: 't1' }, { onlyIds: ['quo_1'] }]);
      for (const name of ['retrySalesbuildrOrder', 'ignoreSalesbuildrOrder']) {
        expect(await all[name]({ externalId: 'quo_2' })).toEqual({ success: false, error: 'not_found' });
        expect(await all[name]({ externalId: 'quo_1' })).toMatchObject({ success: true });
      }
      expect([h.retry, h.ignore].map((mock) => mock.mock.calls.length)).toEqual([1, 1]);
    } finally {
      h.visibleOrders.mockResolvedValue(null);
    }
  });

  it('starts a run on retry, unless one is going that will find the order', async () => {
    await all.retrySalesbuildrOrder({ externalId: 'quo_1' });
    expect(h.scheduleJob).toHaveBeenCalledWith('salesbuildr-sync', { tenantId: 't1', integrationId: 'i1', trigger: 'retry' });
    h.isRunLive.mockReturnValue(true);
    await all.retrySalesbuildrOrder({ externalId: 'quo_1' });
    expect(h.scheduleJob).toHaveBeenCalledTimes(1);
    h.retry.mockResolvedValue(false);
    expect(await all.retrySalesbuildrOrder({ externalId: 'quo_1' })).toEqual({ success: false, error: 'not_found' });
  });
});

describe('opportunity conflicts', () => {
  const decision = { linkId: ID, choices: { progress: 'salesbuildr' }, seen: { progress: 'open:a|lost' }, loss: { loss_reason: 'price', loss_notes: '' } };

  it('stores the choice under the admin\'s own name and starts a run', async () => {
    expect(await all.resolveSalesbuildrOpportunityConflict(decision)).toEqual({ success: true, data: { saved: true } });
    expect(h.resolve).toHaveBeenCalledWith({}, { tenant: 't1', realm: 'https://acme.salesbuildr.com' },
      { ...decision, loss: { loss_reason: 'price', loss_notes: null } }, { qualified: 'st_1' }, 'u1');
    expect(h.scheduleJob).toHaveBeenCalledWith('salesbuildr-sync', { tenantId: 't1', integrationId: 'i1', trigger: 'retry' });
  });

  it('needs permission to change opportunities, a client in scope and a valid choice', async () => {
    h.granted.delete('opportunities:update');
    expect(await all.resolveSalesbuildrOpportunityConflict(decision)).toEqual({ success: false, error: 'forbidden' });
    h.granted.add('opportunities:update');
    h.permits.mockResolvedValue(false);
    expect(await all.resolveSalesbuildrOpportunityConflict(decision)).toMatchObject({ error: 'not_found' });
    expect(await all.getSalesbuildrOpportunityConflict({ linkId: ID })).toMatchObject({ error: 'not_found' });
    h.permits.mockResolvedValue(true);
    for (const patch of [{ choices: { progress: 'both' } }, { choices: { name: 'alga' } }, { loss: { loss_reason: 'bored', loss_notes: null } }, { linkId: 'x' }]) {
      expect(await all.resolveSalesbuildrOpportunityConflict({ ...decision, ...patch })).toMatchObject({ error: 'invalid_settings' });
    }
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('refuses an opportunity that is not waiting for a decision', async () => {
    h.resolve.mockRejectedValueOnce(new SalesbuildrError('not_found', 'This opportunity is not waiting for a decision.'));
    expect(await all.resolveSalesbuildrOpportunityConflict(decision)).toEqual({ success: false, error: 'not_found' });
    expect(h.scheduleJob).not.toHaveBeenCalled();
  });
});

it('offers stages read before together with those of the newest opportunities', async () => {
  h.build.mockResolvedValueOnce({ listOpportunityPage: async () => [{ id: 'o1', pipelineStage: { id: 'st_1', name: 'Qualified' } }, { id: 'o2', pipelineStageId: 'st_2' }, { id: 'o3' }] });
  expect((await all.listSalesbuildrStages()).data.stages).toEqual([{ id: 'st_1', name: 'Qualified' }, { id: 'st_2', name: 'st_2' }]);
});
