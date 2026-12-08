/**
 * assets.find is what makes "every month, ticket the devices with pending
 * updates" buildable, so this pins the three things a workflow author depends
 * on: the query is tenant- and scope-bound, the cap is honest about being a
 * cap, and the output can be fed to forEach / tickets.create / link_entities
 * without an expression function the allowlist does not have.
 *
 * The real tenantDb and the real condition module build the query here —
 * `recordingKnex` compiles it and hands back canned rows instead of opening a
 * connection, so the captured SQL is the SQL production runs.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordingKnex, type CapturedKnexQuery } from '@alga-psa/db/testing';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ACTOR = '22222222-2222-4222-8222-222222222222';
const CLIENT_A = '33333333-3333-4333-8333-333333333333';
const CLIENT_B = '44444444-4444-4444-8444-444444444444';
const NOW = '2026-12-07T12:00:00.000Z';

const state = vi.hoisted(() => ({
  actions: [] as any[],
  rows: [] as any[],
  captured: [] as CapturedKnexQuery[],
  denied: '',
}));

vi.mock('../../../registries/actionRegistry', () => ({
  getActionRegistryV2: () => ({ register: (action: any) => state.actions.push(action) }),
}));

// The maintenance actions have their own suite; registering them here would
// drag their ticket-creation dependencies into this one.
vi.mock('../assetMaintenance', () => ({ registerAssetMaintenanceActions: () => undefined }));

vi.mock('../shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared')>()),
  withTenantTransaction: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn({ tenantId: TENANT, actorUserId: ACTOR, workflowId: CLIENT_A, lineage: [], trx }),
  requirePermission: async (_ctx: unknown, _tx: unknown, permission: { resource: string; action: string }) => {
    if (`${permission.resource}:${permission.action}` === state.denied) {
      throw { category: 'ActionError', code: 'PERMISSION_DENIED', message: 'Permission denied' };
    }
  },
}));

const trx = recordingKnex(state.captured, () => ({ rows: state.rows, command: 'SELECT' })) as any;

import { registerAssetActions } from '../assets';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const ctx = {
  tenantId: TENANT,
  runId: CLIENT_A,
  stepPath: 'root.steps[0]',
  idempotencyKey: 'test',
  attempt: 1,
  nowIso: () => NOW,
  env: {},
  logger,
} as any;

const row = (overrides: Record<string, unknown> = {}) => ({
  asset_id: '55555555-5555-4555-8555-555555555555',
  name: 'WS-001',
  asset_tag: 'WS-001',
  client_id: CLIENT_A,
  client_name: 'Acme',
  asset_type: 'workstation',
  agent_status: null,
  last_seen_at: null,
  warranty_end_date: null,
  pending_patches: null,
  failed_patches: null,
  last_reboot_at: null,
  antivirus_status: null,
  disk_usage: [],
  ...overrides,
});

async function find(input: Record<string, unknown> = {}) {
  const action = state.actions.find((candidate) => candidate.id === 'assets.find');
  if (!action) throw new Error('assets.find is not registered');
  const output = await action.handler(action.inputSchema.parse(input), ctx);
  return action.outputSchema.parse(output);
}

describe('assets.find', () => {
  beforeAll(() => registerAssetActions());
  beforeEach(() => {
    vi.clearAllMocks();
    state.captured.length = 0;
    state.rows = [];
    state.denied = '';
  });

  it('registers one discoverable read action under Business Operations', () => {
    const action = state.actions.find((candidate) => candidate.id === 'assets.find');
    expect(action).toMatchObject({
      version: 1,
      sideEffectful: false,
      idempotency: { mode: 'engineProvided' },
      ui: { label: 'Find Assets', category: 'Business Operations' },
    });
    expect(action.ui.description).toBeTruthy();
    expect(action.examples?.minimal).toBeTruthy();
  });

  it('binds the tenant, the client and every scope filter into one ordered query', async () => {
    state.rows = [row()];

    await find({
      client_id: CLIENT_B,
      asset_type: 'workstation',
      rmm_managed: true,
      conditions: { pending_patches_at_least: 10, agent_status: 'offline' },
      limit: 25,
    });

    expect(state.captured).toHaveLength(1);
    const { sql, bindings } = state.captured[0];
    // Tenant scoping is the facade's, not the action's — but it must be there.
    expect(bindings).toContain(TENANT);
    expect(bindings).toContain(CLIENT_B);
    expect(bindings).toContain('workstation');
    expect(bindings).toContain(10);
    expect(bindings).toContain('offline');
    expect(sql).toContain('"assets"."rmm_provider" is not null');
    expect(sql).toContain('order by "assets"."name" asc, "assets"."asset_id" asc');
    // One row past the cap: that probe is how truncated is known.
    expect(bindings).toContain(26);
  });

  it('defaults to every client and every type when no scope is given', async () => {
    state.rows = [row()];

    await find({});

    const { sql, bindings } = state.captured[0];
    expect(sql).not.toContain('"assets"."client_id" =');
    expect(sql).not.toContain('"assets"."asset_type" =');
    expect(sql).not.toContain('rmm_provider" is not null');
    expect(bindings).toContain(101);
  });

  it('reports a cap as a cap and drops the probe row', async () => {
    state.rows = [
      row({ asset_id: '55555555-5555-4555-8555-555555555551', name: 'A' }),
      row({ asset_id: '55555555-5555-4555-8555-555555555552', name: 'B' }),
      row({ asset_id: '55555555-5555-4555-8555-555555555553', name: 'C' }),
    ];

    const result = await find({ limit: 2 });

    expect(result.count).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.assets.map((asset) => asset.name)).toEqual(['A', 'B']);
    expect(result.first_asset?.name).toBe('A');
  });

  it('does not call an exact fill truncated', async () => {
    state.rows = [row({ asset_id: '55555555-5555-4555-8555-555555555551' }), row({ asset_id: '55555555-5555-4555-8555-555555555552' })];

    expect((await find({ limit: 2 })).truncated).toBe(false);
  });

  it('describes each match by the signals behind it', async () => {
    state.rows = [
      row({
        pending_patches: 14,
        failed_patches: 2,
        agent_status: 'offline',
        last_seen_at: '2026-11-01T08:30:00.000Z',
      }),
      row({
        asset_id: '55555555-5555-4555-8555-555555555556',
        name: 'Reception PC',
        asset_tag: 'WS-002',
        pending_patches: 3,
        disk_usage: [{ name: 'C:', total_gb: 500, utilization_percent: 91.2 }, { name: 'D:', total_gb: 1000 }],
      }),
    ];

    const result = await find({ conditions: { pending_patches_at_least: 1 } });

    expect(result.assets[0].summary).toBe('WS-001 — 14 pending patches, 2 failed patches, agent offline, last seen 2026-11-01');
    expect(result.assets[1].summary).toBe('Reception PC (WS-002) — 3 pending patches, disk 91% used');
    expect(result.assets[1].disk_utilization_percent).toBe(91.2);
    expect(result.summary_markdown).toBe(`- ${result.assets[0].summary}\n- ${result.assets[1].summary}`);
  });

  it('names a warranty that has already lapsed as expired, not as negative days left', async () => {
    state.rows = [row({ warranty_end_date: '2026-11-07T12:00:00.000Z' })];

    const result = await find({ conditions: { warranty_ends_within_days: 30 } });

    expect(result.assets[0].warranty_days_remaining).toBe(-30);
    expect(result.assets[0].summary).toBe('WS-001 — warranty expired 30d ago');
  });

  it('reports nothing for a device type with no extension row and no agent', async () => {
    // A printer has no workstation/server record, so every RMM signal is null
    // from the left joins — the row still describes itself.
    state.rows = [row({ name: 'Front desk printer', asset_tag: 'PR-001', asset_type: 'printer' })];

    const result = await find({});

    expect(result.assets[0]).toMatchObject({
      asset_type: 'printer',
      pending_patches: null,
      failed_patches: null,
      agent_status: null,
      last_seen_at: null,
      last_reboot_at: null,
      warranty_end_date: null,
      warranty_days_remaining: null,
      disk_utilization_percent: null,
      antivirus_status: null,
      summary: 'Front desk printer (PR-001)',
    });
  });

  it('groups the same assets by client so one ticket per client is buildable', async () => {
    state.rows = [
      row({ asset_id: '55555555-5555-4555-8555-555555555551', name: 'A', asset_tag: 'A', pending_patches: 4 }),
      row({ asset_id: '55555555-5555-4555-8555-555555555552', name: 'B', asset_tag: 'B', client_id: CLIENT_B, client_name: 'Globex', pending_patches: 7 }),
      row({ asset_id: '55555555-5555-4555-8555-555555555553', name: 'C', asset_tag: 'C', pending_patches: 9 }),
    ];

    const result = await find({ conditions: { pending_patches_at_least: 1 } });

    expect(result.clients).toHaveLength(2);
    // First appearance order, so the grouped list does not invent a second ordering.
    expect(result.clients.map((group) => group.client_id)).toEqual([CLIENT_A, CLIENT_B]);
    expect(result.clients[0]).toMatchObject({ client_name: 'Acme', count: 2 });
    expect(result.clients[0].assets.map((asset) => asset.name)).toEqual(['A', 'C']);
    expect(result.clients[0].summary_markdown).toBe('- A — 4 pending patches\n- C — 9 pending patches');
    expect(result.clients[1]).toMatchObject({ client_id: CLIENT_B, count: 1 });
    expect(result.clients[1].summary_markdown).toBe('- B — 7 pending patches');
  });

  it('returns an empty result rather than failing when nothing matches', async () => {
    const result = await find({ conditions: { has_failed_patches: true } });

    expect(result).toMatchObject({ assets: [], clients: [], count: 0, truncated: false, first_asset: null, summary_markdown: '' });
  });

  it('fails the step on an empty result only when asked to', async () => {
    await expect(find({ on_not_found: 'error' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses to read assets without asset:read', async () => {
    state.denied = 'asset:read';

    await expect(find({})).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(state.captured).toHaveLength(0);
  });

  it('logs the shape of the run without logging the matched devices', async () => {
    state.rows = [row({ pending_patches: 12 })];

    await find({ client_id: CLIENT_A, conditions: { pending_patches_at_least: 10 } });

    expect(logger.info).toHaveBeenCalledWith('workflow_action:assets.find', expect.objectContaining({
      conditions: ['pending_patches_at_least'],
      scoped_to_client: true,
      result_count: 1,
      client_count: 1,
      limit: 100,
      truncated: false,
    }));
  });

  it('caps the limit a workflow can ask for', async () => {
    const action = state.actions.find((candidate) => candidate.id === 'assets.find');
    expect(() => action.inputSchema.parse({ limit: 501 })).toThrow();
    expect(action.inputSchema.parse({}).limit).toBe(100);
  });
});
