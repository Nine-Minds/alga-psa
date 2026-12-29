import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';

import {
  registerWorkflowScheduleJobRunner,
  resetWorkflowScheduleJobRunner
} from '@alga-psa/workflows/lib/jobRunnerProvider';
import { getSchemaRegistry, initializeWorkflowRuntimeV2 } from '@alga-psa/workflows/runtime';
import {
  buildWorkflowDefinition,
  ensureWorkflowRuntimeV2TestRegistrations,
  stateSetStep
} from '../helpers/workflowRuntimeV2TestHelpers';

type WorkflowRecord = Record<string, any>;
type VersionRecord = Record<string, any>;
type ScheduleRecord = Record<string, any>;

let workflowRecord: WorkflowRecord | null = null;
const versionRecords = new Map<number, VersionRecord>();
const scheduleRecords = new Map<string, ScheduleRecord>();

const hasPermissionMock = vi.fn(async () => true);
const runner = {
  scheduleJobAt: vi.fn(async () => ({ jobId: uuidv4(), externalId: `one-${uuidv4()}` })),
  scheduleRecurringJob: vi.fn(async () => ({ jobId: uuidv4(), externalId: `rec-${uuidv4()}` })),
  cancelJob: vi.fn(async () => true),
  getJobStatus: vi.fn(async () => ({ status: 'cancelled' }))
};
const hasTableMock = vi.fn(async (table: string) => table === 'tenant_workflow_schedule');

const knexMock: any = vi.fn((table: string) => {
  if (table === 'workflow_definitions') {
    return {
      insert: vi.fn((data: WorkflowRecord) => ({
        returning: vi.fn(async () => {
          workflowRecord = { ...data };
          return [workflowRecord];
        })
      })),
      where: vi.fn((criteria: Record<string, unknown>) => ({
        select: vi.fn().mockReturnThis(),
        forUpdate: vi.fn().mockReturnThis(),
        first: vi.fn(async () => {
          if (!workflowRecord) return null;
          return workflowRecord.workflow_id === criteria.workflow_id ? workflowRecord : null;
        }),
        update: vi.fn((data: WorkflowRecord) => ({
          returning: vi.fn(async () => {
            if (!workflowRecord || workflowRecord.workflow_id !== criteria.workflow_id) {
              return [];
            }
            workflowRecord = {
              ...workflowRecord,
              ...data,
            };
            return [workflowRecord];
          })
        })),
      })),
      select: vi.fn(async () => (workflowRecord ? [workflowRecord] : [])),
      first: vi.fn(async () => workflowRecord),
    };
  }

  if (table === 'workflow_definition_versions') {
    const buildFiltered = (criteria?: Record<string, unknown>) =>
      Array.from(versionRecords.values()).filter((row) => {
        if (!criteria) return true;
        return Object.entries(criteria).every(([key, value]) => (row as any)[key] === value);
      });

    return {
      insert: vi.fn((data: VersionRecord) => ({
        returning: vi.fn(async () => {
          const record = { version_id: uuidv4(), ...data };
          versionRecords.set(Number(record.version), record);
          return [record];
        })
      })),
      where: vi.fn((criteria: Record<string, unknown>) => ({
        first: vi.fn(async () => buildFiltered(criteria)[0] ?? null),
        orderBy: vi.fn((_column: string, direction: 'asc' | 'desc' = 'asc') => {
          const filtered = buildFiltered(criteria).sort((a, b) => {
            const av = Number((a as any).version ?? 0);
            const bv = Number((b as any).version ?? 0);
            return direction === 'desc' ? bv - av : av - bv;
          });
          return filtered;
        }),
        max: vi.fn(() => ({
          first: vi.fn(async () => ({
            max_version: versionRecords.size > 0 ? Math.max(...versionRecords.keys()) : null
          }))
        })),
        update: vi.fn((data: VersionRecord) => ({
          returning: vi.fn(async () => {
            const current = buildFiltered(criteria)[0];
            if (!current) return [];
            const updated = { ...current, ...data };
            versionRecords.set(Number(updated.version), updated);
            return [updated];
          })
        })),
      })),
      max: vi.fn(() => ({
        first: vi.fn(async () => ({
          max_version: versionRecords.size > 0 ? Math.max(...versionRecords.keys()) : null
        }))
      })),
      first: vi.fn(async () => buildFiltered()[0] ?? null),
    };
  }

  if (table === 'tenant_workflow_schedule') {
    const buildFiltered = (criteria?: Record<string, unknown>) =>
      Array.from(scheduleRecords.values()).filter((row) => {
        if (!criteria) return true;
        return Object.entries(criteria).every(([key, value]) => (row as any)[key] === value);
      });

    return {
      insert: vi.fn((data: ScheduleRecord) => ({
        returning: vi.fn(async () => {
          const record = {
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...data
          };
          scheduleRecords.set(String(record.id), record);
          return [record];
        })
      })),
      where: vi.fn((criteria: Record<string, unknown>) => ({
        first: vi.fn(async () => buildFiltered(criteria)[0] ?? null),
        orderBy: vi.fn((_column: string, _direction: 'asc' | 'desc' = 'asc') => buildFiltered(criteria)),
        update: vi.fn((data: ScheduleRecord) => ({
          returning: vi.fn(async () => {
            const current = buildFiltered(criteria)[0];
            if (!current) return [];
            const updated = {
              ...current,
              ...data,
              updated_at: new Date().toISOString()
            };
            scheduleRecords.set(String(updated.id), updated);
            return [updated];
          })
        })),
        del: vi.fn(async () => {
          const targets = buildFiltered(criteria);
          for (const row of targets) {
            scheduleRecords.delete(String((row as any).id));
          }
          return targets.length;
        }),
      })),
      whereIn: vi.fn((column: string, values: unknown[]) => ({
        orderBy: vi.fn((_c: string, _d: 'asc' | 'desc' = 'asc') =>
          Array.from(scheduleRecords.values()).filter((row) => values.includes((row as any)[column]))
        )
      })),
      select: vi.fn(async () => Array.from(scheduleRecords.values())),
      first: vi.fn(async () => Array.from(scheduleRecords.values())[0] ?? null),
    };
  }
  if (table === 'tag_references') {
    return { where: vi.fn(() => ({ pluck: vi.fn(async () => []), del: vi.fn(async () => 0) })) };
  }
  throw new Error(`Unexpected table access: ${table}`);
});
knexMock.isTransaction = true;
knexMock.schema = {
  hasTable: hasTableMock
};

vi.mock('@alga-psa/core', () => ({
  deleteEntityWithValidation: vi.fn()
}));

vi.mock('@alga-psa/analytics', () => ({
  analytics: {
    capture: vi.fn()
  }
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    scoped: (t: string) => conn(t),
    subquery: (t: string) => conn(t),
    parentScopedTable: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
    tenantJoinSubquery: (q: any, sub: any, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(sub) ?? q) : (q.join?.(sub) ?? q),
    tenantWhereColumn: (q: any) => q,
  }),
  createTenantKnex: vi.fn(async () => ({ knex: knexMock, tenant: 'tenant-1' })),
  withTransaction: (conn: any, callback: (trx: any) => Promise<unknown>) => callback(conn),
  auditLog: vi.fn(async () => undefined)
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (input: unknown) => fn(
    { user_id: 'user-1', user_type: 'internal', roles: [] },
    { tenant: 'tenant-1' },
    input
  ),
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
  getCurrentUser: vi.fn(async () => ({ user_id: 'user-1', user_type: 'internal', roles: [] })),
  preCheckDeletion: vi.fn()
}));

vi.mock('@alga-psa/workflows/persistence/workflowDefinitionModelV2', () => ({
  default: {
    create: vi.fn(async (_knex: unknown, data: WorkflowRecord) => {
      workflowRecord = { ...data };
      return workflowRecord;
    }),
    getById: vi.fn(async () => workflowRecord),
    update: vi.fn(async (_knex: unknown, _workflowId: string, data: WorkflowRecord) => {
      workflowRecord = { ...(workflowRecord ?? {}), ...data };
      return workflowRecord;
    }),
    list: vi.fn(async () => (workflowRecord ? [workflowRecord] : []))
  }
}));

vi.mock('@alga-psa/workflows/persistence/workflowDefinitionVersionModelV2', () => ({
  default: {
    create: vi.fn(async (_knex: unknown, data: VersionRecord) => {
      const record = { ...data };
      versionRecords.set(Number(record.version), record);
      return record;
    }),
    getByWorkflowAndVersion: vi.fn(async (_knex: unknown, _workflowId: string, version: number) =>
      versionRecords.get(Number(version)) ?? null),
    listByWorkflow: vi.fn(async () => Array.from(versionRecords.values()).sort((a, b) => Number(b.version) - Number(a.version)))
  }
}));

vi.mock('@alga-psa/workflows/persistence/workflowScheduleStateModel', () => ({
  default: {
    create: vi.fn(async (_knex: unknown, data: ScheduleRecord) => {
      const record = {
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        ...data
      };
      scheduleRecords.set(String(record.id), record);
      return record;
    }),
    update: vi.fn(async (_knex: unknown, scheduleId: string, data: ScheduleRecord) => {
      const existing = scheduleRecords.get(scheduleId);
      if (!existing) {
        throw new Error(`Missing schedule ${scheduleId}`);
      }
      const updated = {
        ...existing,
        ...data,
        updated_at: new Date().toISOString()
      };
      scheduleRecords.set(scheduleId, updated);
      return updated;
    }),
    getById: vi.fn(async (_knex: unknown, scheduleId: string) => scheduleRecords.get(scheduleId) ?? null),
    getByWorkflowId: vi.fn(async (_knex: unknown, workflowId: string) =>
      Array.from(scheduleRecords.values()).find((row) => row.workflow_id === workflowId) ?? null),
    listByWorkflowId: vi.fn(async (_knex: unknown, workflowId: string) =>
      Array.from(scheduleRecords.values()).filter((row) => row.workflow_id === workflowId)),
    listByWorkflowIds: vi.fn(async (_knex: unknown, workflowIds: string[]) =>
      Array.from(scheduleRecords.values()).filter((row) => workflowIds.includes(String(row.workflow_id)))),
    deleteById: vi.fn(async (_knex: unknown, scheduleId: string) => Number(scheduleRecords.delete(scheduleId))),
    deleteByWorkflowId: vi.fn(async (_knex: unknown, workflowId: string) => {
      let count = 0;
      for (const [scheduleId, row] of scheduleRecords.entries()) {
        if (row.workflow_id === workflowId) {
          scheduleRecords.delete(scheduleId);
          count += 1;
        }
      }
      return count;
    })
  }
}));

vi.mock('@alga-psa/workflows/models/eventCatalog', () => ({
  EventCatalogModel: {
    getByEventType: vi.fn(async () => null)
  }
}));

import {
  createWorkflowDefinitionAction,
  publishWorkflowDefinitionAction
} from '@alga-psa/workflows/actions-psa/workflows-runtime-v2-actions';

const SCHEDULE_PUBLISH_V1_REF = 'payload.SchedulePublish.v1';
const SCHEDULE_PUBLISH_V2_REF = 'payload.SchedulePublish.v2';

const buildDefinition = (workflowId: string, name: string, version: number, payloadSchemaRef: string) => ({
  id: workflowId,
  ...buildWorkflowDefinition({
    name,
    version,
    payloadSchemaRef,
    steps: [stateSetStep('state-1', 'READY')]
  })
});

async function createPublishedWorkflow(name: string, payloadSchemaRef: string): Promise<string> {
  const workflowId = uuidv4();
  const createResult = await createWorkflowDefinitionAction({
    definition: buildDefinition(workflowId, name, 1, payloadSchemaRef),
    payloadSchemaMode: 'pinned',
    pinnedPayloadSchemaRef: payloadSchemaRef
  });

  const publishResult = await publishWorkflowDefinitionAction({
    workflowId: createResult.workflowId,
    version: 1
  });
  expect(publishResult.ok).toBe(true);
  return createResult.workflowId;
}

function seedSchedule(params: {
  workflowId: string;
  name: string;
  triggerType: 'schedule' | 'recurring';
  payload: Record<string, unknown>;
  enabled?: boolean;
  status?: 'scheduled' | 'paused' | 'disabled' | 'completed' | 'failed';
  workflowVersion?: number;
  runAt?: string | null;
  cron?: string | null;
  timezone?: string | null;
}) {
  const id = uuidv4();
  scheduleRecords.set(id, {
    id,
    tenant: 'tenant-1',
    workflow_id: params.workflowId,
    workflow_version: params.workflowVersion ?? 1,
    name: params.name,
    trigger_type: params.triggerType,
    run_at: params.runAt ?? null,
    cron: params.cron ?? null,
    timezone: params.timezone ?? null,
    payload_json: params.payload,
    enabled: params.enabled ?? true,
    status: params.status ?? 'scheduled',
    job_id: `job-${id}`,
    runner_schedule_id: `runner-${id}`,
    last_error: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  });
  return id;
}

describe('workflow external schedules publish lifecycle unit tests', () => {
  afterEach(() => {
    resetWorkflowScheduleJobRunner();
  });

  beforeEach(() => {
    workflowRecord = null;
    versionRecords.clear();
    scheduleRecords.clear();
    knexMock.mockClear();
    hasPermissionMock.mockReset();
    hasPermissionMock.mockResolvedValue(true);
    runner.scheduleJobAt.mockClear();
    runner.scheduleRecurringJob.mockClear();
    runner.cancelJob.mockClear();
    runner.getJobStatus.mockClear();
    hasTableMock.mockReset();
    hasTableMock.mockResolvedValue(true);
    registerWorkflowScheduleJobRunner(async () => runner);

    initializeWorkflowRuntimeV2();
    ensureWorkflowRuntimeV2TestRegistrations();
    const schemaRegistry = getSchemaRegistry();
    if (!schemaRegistry.has(SCHEDULE_PUBLISH_V1_REF)) {
      schemaRegistry.register(SCHEDULE_PUBLISH_V1_REF, z.object({
        accountId: z.string().min(1)
      }).passthrough());
    }
    if (!schemaRegistry.has(SCHEDULE_PUBLISH_V2_REF)) {
      schemaRegistry.register(SCHEDULE_PUBLISH_V2_REF, z.object({
        accountId: z.string().min(1),
        threshold: z.number().int().positive()
      }).passthrough());
    }
  });

  it('T021: valid schedules rebind to the newest published workflow version', async () => {
    const workflowId = await createPublishedWorkflow('Publish valid workflow', SCHEDULE_PUBLISH_V1_REF);
    const scheduleId = seedSchedule({
      workflowId,
      name: 'Valid recurring',
      triggerType: 'recurring',
      payload: { accountId: 'acct-1' },
      cron: '0 9 * * *',
      timezone: 'UTC'
    });

    const publishResult = await publishWorkflowDefinitionAction({
      workflowId,
      version: 2,
      definition: buildDefinition(workflowId, 'Publish valid workflow', 2, SCHEDULE_PUBLISH_V1_REF)
    });

    expect(publishResult.ok).toBe(true);
    const schedule = scheduleRecords.get(scheduleId)!;
    expect(schedule.workflow_version).toBe(2);
    expect(schedule.enabled).toBe(true);
    expect(schedule.status).toBe('scheduled');
    expect(schedule.last_error).toBeNull();
    expect(runner.cancelJob).not.toHaveBeenCalled();
  });

  it('T022: invalid schedules are preserved and marked non-runnable when the new published version rejects their payload', async () => {
    const workflowId = await createPublishedWorkflow('Invalidation workflow', SCHEDULE_PUBLISH_V1_REF);
    const scheduleId = seedSchedule({
      workflowId,
      name: 'Will become invalid',
      triggerType: 'recurring',
      payload: { accountId: 'acct-1' },
      cron: '0 9 * * *',
      timezone: 'UTC'
    });

    const publishResult = await publishWorkflowDefinitionAction({
      workflowId,
      version: 2,
      definition: buildDefinition(workflowId, 'Invalidation workflow', 2, SCHEDULE_PUBLISH_V2_REF)
    });

    expect(publishResult.ok).toBe(true);
    const schedule = scheduleRecords.get(scheduleId)!;
    expect(schedule.workflow_version).toBe(1);
    expect(schedule.enabled).toBe(false);
    expect(schedule.status).toBe('failed');
    expect(schedule.job_id).toBeNull();
    expect(schedule.runner_schedule_id).toBeNull();
    expect(String(schedule.last_error)).toContain('threshold');
    expect(runner.cancelJob).toHaveBeenCalledTimes(1);
  });

  it('T023: revalidation runs for every schedule attached to the workflow, not just one schedule', async () => {
    const workflowId = await createPublishedWorkflow('Many schedules workflow', SCHEDULE_PUBLISH_V1_REF);
    const firstId = seedSchedule({
      workflowId,
      name: 'First valid',
      triggerType: 'schedule',
      payload: { accountId: 'acct-1' },
      runAt: '2099-01-01T10:00:00.000Z'
    });
    const secondId = seedSchedule({
      workflowId,
      name: 'Second valid',
      triggerType: 'recurring',
      payload: { accountId: 'acct-2' },
      cron: '0 9 * * *',
      timezone: 'UTC'
    });

    const publishResult = await publishWorkflowDefinitionAction({
      workflowId,
      version: 2,
      definition: buildDefinition(workflowId, 'Many schedules workflow', 2, SCHEDULE_PUBLISH_V1_REF)
    });

    expect(publishResult.ok).toBe(true);
    expect(scheduleRecords.get(firstId)?.workflow_version).toBe(2);
    expect(scheduleRecords.get(secondId)?.workflow_version).toBe(2);
    expect(scheduleRecords.get(firstId)?.last_error).toBeNull();
    expect(scheduleRecords.get(secondId)?.last_error).toBeNull();
  });

  it('T024: a workflow with mixed valid and invalid schedules only rebinds the valid ones', async () => {
    const workflowId = await createPublishedWorkflow('Mixed validity workflow', SCHEDULE_PUBLISH_V1_REF);
    const validId = seedSchedule({
      workflowId,
      name: 'Valid after publish',
      triggerType: 'recurring',
      payload: { accountId: 'acct-1', threshold: 2 },
      cron: '0 9 * * *',
      timezone: 'UTC'
    });
    const invalidId = seedSchedule({
      workflowId,
      name: 'Invalid after publish',
      triggerType: 'schedule',
      payload: { accountId: 'acct-2' },
      runAt: '2099-01-01T10:00:00.000Z'
    });

    const publishResult = await publishWorkflowDefinitionAction({
      workflowId,
      version: 2,
      definition: buildDefinition(workflowId, 'Mixed validity workflow', 2, SCHEDULE_PUBLISH_V2_REF)
    });

    expect(publishResult.ok).toBe(true);

    const valid = scheduleRecords.get(validId)!;
    const invalid = scheduleRecords.get(invalidId)!;
    expect(valid.workflow_version).toBe(2);
    expect(valid.enabled).toBe(true);
    expect(valid.status).toBe('scheduled');
    expect(valid.last_error).toBeNull();

    expect(invalid.workflow_version).toBe(1);
    expect(invalid.enabled).toBe(false);
    expect(invalid.status).toBe('failed');
    expect(String(invalid.last_error)).toContain('threshold');
  });

  it('skips external schedule sync during publish when the optional schedule table is unavailable', async () => {
    hasTableMock.mockResolvedValue(false);

    const workflowId = uuidv4();
    const createResult = await createWorkflowDefinitionAction({
      definition: {
        id: workflowId,
        ...buildWorkflowDefinition({
          name: 'Missing schedule table',
          version: 1,
          trigger: {
            type: 'schedule',
            runAt: '2099-01-01T10:00:00.000Z'
          },
          payloadSchemaRef: SCHEDULE_PUBLISH_V1_REF,
          steps: [stateSetStep('state-1', 'READY')]
        })
      },
      payloadSchemaMode: 'pinned',
      pinnedPayloadSchemaRef: SCHEDULE_PUBLISH_V1_REF
    });

    const publishResult = await publishWorkflowDefinitionAction({
      workflowId: createResult.workflowId,
      version: 1
    });

    expect(publishResult.ok).toBe(true);
    expect(scheduleRecords.size).toBe(0);
    expect(runner.scheduleJobAt).not.toHaveBeenCalled();
    expect(runner.scheduleRecurringJob).not.toHaveBeenCalled();
  });
});
