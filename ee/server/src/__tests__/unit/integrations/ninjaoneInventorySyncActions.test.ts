import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The trigger actions schedule 'rmm-inventory-sync' and return a jobId; they
 * never walk the fleet inside the request. Also covers the durable duplicate
 * guard (incl. stale `running` recovery) and the inventorySync field on the
 * compliance summary.
 */

const TENANT = 'tenant-inv';
const user = { user_id: 'user-1', tenant: TENANT, user_type: 'internal' };

const h = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  scheduleJob: vi.fn(),
  integration: null as Record<string, unknown> | null,
  jobRow: null as Record<string, unknown> | null,
  updates: [] as Array<Record<string, unknown>>,
  whereRaw: vi.fn(),
  syncSoftware: vi.fn(),
  syncPatches: vi.fn(),
  summaryCounts: {} as Record<string, unknown>,
  jobRunnerModuleLoads: 0,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...a: unknown[]) => Promise<unknown>) => (...a: unknown[]) => fn(user, { tenant: TENANT }, ...a),
  hasPermission: h.hasPermission,
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: vi.fn() }));
vi.mock('@/lib/db', () => ({
  createTenantKnex: async () => ({ knex: { raw: (sql: string, b: unknown[]) => ({ sql, b }) }, tenant: TENANT }),
}));
vi.mock('@alga-psa/db', () => ({
  withTransaction: vi.fn(),
  tenantDb: () => ({
    tenantJoin: vi.fn(),
    table: (name: string) => {
      const b: any = {};
      for (const m of ['where', 'whereNotNull', 'select', 'groupBy', 'count', 'countDistinct']) b[m] = () => b;
      b.whereRaw = (...a: unknown[]) => { h.whereRaw(...a); return b; };
      b.update = async (row: Record<string, unknown>) => { h.updates.push(row); return 1; };
      b.first = async () => {
        if (name === 'rmm_integrations') return h.integration;
        if (name === 'jobs') return h.jobRow;
        return { count: 0 };
      };
      b.then = (resolve: (v: unknown) => unknown) => resolve([]);
      return b;
    },
  }),
}));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
// The factory runs when the module is first evaluated, so the counter records
// whether importing the action module drags in the job-runner graph.
vi.mock('server/src/lib/jobs/initializeJobRunner', () => {
  h.jobRunnerModuleLoads += 1;
  return {
    getJobRunnerInstance: () => ({ scheduleJob: h.scheduleJob }),
    initializeJobRunner: async () => ({ scheduleJob: h.scheduleJob }),
  };
});
// If the action ever pulls these in again, the "not called" assertions catch it.
vi.mock('@ee/lib/integrations/ninjaone/sync/softwareSync', () => ({ syncSoftwareInventory: h.syncSoftware }));
vi.mock('@ee/lib/integrations/ninjaone/sync/patchSync', () => ({ syncPatchStatus: h.syncPatches }));

const actions = await import('@ee/lib/actions/integrations/ninjaoneActions');
const { triggerSoftwareInventorySync, triggerPatchStatusSync, getRmmComplianceSummary, getRmmInventorySyncStatus } = actions;
const jobRunnerLoadsAtImport = h.jobRunnerModuleLoads;

// initializeJobRunner registers every job handler; loading it at import time made
// this action module (and the NinjaOne settings page) depend on every handler's
// imports, and an unrelated handler's unresolvable import broke it.
describe('job runner loading', () => {
  it('importing the actions module does not load the job runner', () => {
    expect(jobRunnerLoadsAtImport).toBe(0);
  });

  it('a trigger loads the job runner on demand to schedule the sync', async () => {
    h.hasPermission.mockResolvedValue(true);
    h.scheduleJob.mockResolvedValue({ jobId: 'job-new', externalId: 'ext' });
    h.integration = { integration_id: 'int-1', settings: {} };
    h.jobRow = null;
    await triggerSoftwareInventorySync();
    expect(h.jobRunnerModuleLoads).toBe(1);
    expect(h.scheduleJob).toHaveBeenCalled();
  });
});

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
// Fresh by heartbeat; the heartbeat is the source of liveness, not jobs.status.
const runningRecord = () => ({ status: 'running', jobId: 'job-live', startedAt: ago(20 * 60_000), heartbeatAt: ago(10_000), done: 100, total: 831 });
const staleRecord = () => ({ status: 'running', jobId: 'job-live', startedAt: ago(30 * 60_000), heartbeatAt: ago(6 * 60_000) });

beforeEach(() => {
  vi.clearAllMocks();
  h.updates.length = 0;
  h.hasPermission.mockResolvedValue(true);
  h.scheduleJob.mockResolvedValue({ jobId: 'job-new', externalId: 'ext' });
  h.integration = { integration_id: 'int-1', settings: {} };
  h.jobRow = null;
});

describe.each([
  ['software', triggerSoftwareInventorySync],
  ['patches', triggerPatchStatusSync],
] as const)('%s trigger action', (kind, trigger) => {
  it('schedules the job, returns its jobId and never runs the sync inline', async () => {
    const result = await trigger();
    expect(result).toEqual({ success: true, jobId: 'job-new' });
    expect(h.scheduleJob).toHaveBeenCalledTimes(1);
    const [name, data, opts] = h.scheduleJob.mock.calls[0];
    expect(name).toBe('rmm-inventory-sync');
    expect(data).toMatchObject({ tenantId: TENANT, integrationId: 'int-1', provider: 'ninjaone', kind, performedBy: 'user-1' });
    expect(opts.singletonKey).toBe(`rmm-inventory-sync:${TENANT}:int-1:${kind}`);
    expect(h.syncSoftware).not.toHaveBeenCalled();
    expect(h.syncPatches).not.toHaveBeenCalled();
  });

  it('writes a `running` record for the new job (not clobbering this job\'s own outcome)', async () => {
    await trigger();
    expect(h.updates).toHaveLength(1);
    const patch = h.updates[0].settings as { b: unknown[] };
    expect(patch.b[0]).toBe(kind);
    expect(JSON.parse(patch.b[1] as string)).toMatchObject({ status: 'running', jobId: 'job-new' });
    expect(h.whereRaw).toHaveBeenCalledWith(expect.stringContaining('<>'), [kind, 'job-new']);
  });

  it('returns the in-flight jobId instead of scheduling a duplicate', async () => {
    h.integration = { integration_id: 'int-1', settings: { inventorySync: { [kind]: runningRecord() } } };
    h.jobRow = { status: 'processing', runner_type: 'pgboss' };
    expect(await trigger()).toEqual({ success: true, jobId: 'job-live' });
    expect(h.scheduleJob).not.toHaveBeenCalled();
    expect(h.updates).toHaveLength(0);
  });

  // Temporal forwards the job fire-and-forget: the jobs row is terminal while the walk runs.
  it.each(['completed', 'failed'])('a forwarded (temporal) job reading %s does NOT make a fresh running record stale', async (status) => {
    h.integration = { integration_id: 'int-1', settings: { inventorySync: { [kind]: runningRecord() } } };
    h.jobRow = { status, runner_type: 'temporal' };
    expect(await trigger()).toEqual({ success: true, jobId: 'job-live' });
    expect(h.scheduleJob).not.toHaveBeenCalled();
  });

  it('a fresh running record whose job row is missing is still live', async () => {
    h.integration = { integration_id: 'int-1', settings: { inventorySync: { [kind]: runningRecord() } } };
    h.jobRow = null;
    expect(await trigger()).toEqual({ success: true, jobId: 'job-live' });
    expect(h.scheduleJob).not.toHaveBeenCalled();
  });

  it('a running record with no heartbeat yet counts as live from startedAt', async () => {
    h.integration = { integration_id: 'int-1', settings: { inventorySync: { [kind]: { status: 'running', jobId: 'job-live', startedAt: ago(5_000) } } } };
    h.jobRow = { status: 'pending', runner_type: 'temporal' };
    expect(await trigger()).toEqual({ success: true, jobId: 'job-live' });
  });

  it.each(['temporal', 'pgboss'])('a stale heartbeat (%s) is overwritten and a new job scheduled', async (runner_type) => {
    h.integration = { integration_id: 'int-1', settings: JSON.stringify({ inventorySync: { [kind]: staleRecord() } }) };
    h.jobRow = { status: 'processing', runner_type };
    expect(await trigger()).toEqual({ success: true, jobId: 'job-new' });
    expect(h.scheduleJob).toHaveBeenCalledTimes(1);
  });

  it.each(['completed', 'failed'])('on pg-boss a terminal job (%s) with a still-fresh running record is declared stale', async (status) => {
    h.integration = { integration_id: 'int-1', settings: { inventorySync: { [kind]: runningRecord() } } };
    h.jobRow = { status, runner_type: 'pgboss' };
    expect(await trigger()).toEqual({ success: true, jobId: 'job-new' });
    expect(h.scheduleJob).toHaveBeenCalledTimes(1);
  });

  it('a finished outcome (not running) never blocks a new run', async () => {
    h.integration = {
      integration_id: 'int-1',
      settings: { inventorySync: { [kind]: { status: 'partial', jobId: 'job-old', assetsFailed: 1 } } },
    };
    expect(await trigger()).toEqual({ success: true, jobId: 'job-new' });
  });

  it('refuses a user without asset:update and schedules nothing', async () => {
    h.hasPermission.mockResolvedValue(false);
    const result = await trigger();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/permission/i);
    expect(result.jobId).toBeUndefined();
    expect(h.scheduleJob).not.toHaveBeenCalled();
  });

  it('refuses when NinjaOne is not configured', async () => {
    h.integration = null;
    const result = await trigger();
    expect(result.success).toBe(false);
    expect(h.scheduleJob).not.toHaveBeenCalled();
  });

  it('reports a scheduling failure as a structural refusal, not a sync result', async () => {
    h.scheduleJob.mockRejectedValue(new Error('queue down'));
    const result = await trigger();
    expect(result.success).toBe(false);
    expect(result.jobId).toBeUndefined();
  });
});

describe('triggerSoftwareInventorySync options', () => {
  it('defaults trackChanges to true and forwards assetIds', async () => {
    await triggerSoftwareInventorySync({ assetIds: ['a1'] });
    expect(h.scheduleJob.mock.calls[0][1]).toMatchObject({ assetIds: ['a1'], trackChanges: true });
  });
});

describe('action module', () => {
  it('does not import the sync modules or revalidate from the schedulers', () => {
    const src = readFileSync(
      path.resolve(__dirname, '../../../lib/actions/integrations/ninjaoneActions.ts'),
      'utf8',
    );
    // searchSoftware (a different action) legitimately imports softwareSync, so
    // assert on the scheduler section only.
    const schedulerSrc = src.slice(
      src.indexOf('const NON_TERMINAL_JOB_STATUSES'),
      src.indexOf('Search for software across all assets'),
    );
    expect(schedulerSrc.length).toBeGreaterThan(500);
    expect(schedulerSrc).not.toMatch(/softwareSync|patchSync|syncSoftwareInventory|syncPatchStatus/);
    expect(schedulerSrc).not.toMatch(/revalidatePath/);
    expect(src).not.toMatch(/import\s[^;]*sync\/(softwareSync|patchSync)/);
  });
});

describe('getRmmComplianceSummary inventorySync', () => {
  it('returns the stored per-kind records from integration settings', async () => {
    const partial = {
      status: 'partial', assetsProcessed: 831, assetsUpdated: 828, assetsFailed: 3, errorCount: 3,
      errors: ['a', 'b', 'c'], startedAt: 's', completedAt: 'e', jobId: 'job-1',
    };
    const running = runningRecord();
    h.integration = { last_sync_at: null, settings: { tokenLifecycle: { status: 'ok' }, inventorySync: { software: partial, patches: running } } };
    const result = await getRmmComplianceSummary();
    expect(result.success).toBe(true);
    // running records additionally carry the server-computed `stale` flag
    expect(result.summary?.inventorySync).toEqual({ software: partial, patches: { ...running, stale: false } });
  });

  it('returns an empty inventorySync when nothing has run', async () => {
    h.integration = { last_sync_at: null, settings: {} };
    const result = await getRmmComplianceSummary();
    expect(result.summary?.inventorySync).toEqual({});
  });
});

describe('getRmmInventorySyncStatus', () => {
  it('returns only the inventorySync records, flagging a stale heartbeat', async () => {
    const stale = staleRecord();
    h.integration = { settings: { inventorySync: { software: runningRecord(), patches: stale } } };
    const result = await getRmmInventorySyncStatus();
    expect(result.success).toBe(true);
    expect(result.inventorySync?.software).toMatchObject({ status: 'running', stale: false, done: 100, total: 831 });
    expect(result.inventorySync?.patches).toMatchObject({ status: 'running', stale: true });
  });

  it('refuses without asset:read', async () => {
    h.hasPermission.mockResolvedValue(false);
    const result = await getRmmInventorySyncStatus();
    expect(result.success).toBe(false);
    expect(result.inventorySync).toBeUndefined();
  });
});
