/**
 * Two submits of one task on two committed connections. This cannot run in the shared
 * test transaction: the row lock is what is being tested.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant } from '../../../../test-utils/testDataFactory';
import { createActor, seedWorkflowTask } from '../../helpers/workflowTaskAccessFixtures';

const dbRef = vi.hoisted(() => ({ db: null as any, tenant: '' }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: dbRef.db, tenant: dbRef.tenant })) };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

// Validation is not under test, and the seeded system form is irrelevant to the race.
vi.mock('@shared/task-inbox', () => ({
  getFormRegistry: () => ({ validateFormData: async () => ({ valid: true, errors: [] }) }),
}));

import { submitTaskFormForApi } from '@alga-psa/workflows/actions/workflow-actions/taskInboxCore';

async function blockedBackends(db: Knex): Promise<number> {
  const result = await db.raw(
    "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
  );
  return result.rows[0].count;
}

describe('workflow task concurrent submit', () => {
  let db: Knex;
  let tenantId = '';
  let user: IUserWithRoles;

  beforeAll(async () => {
    db = await createTestDbConnection();
    tenantId = (await db('tenants').first('tenant'))?.tenant ?? (await createTenant(db));
    user = await createActor(db, tenantId);
    dbRef.db = db;
    dbRef.tenant = tenantId;
  }, 120_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('gives one success and one conflict, and keeps the first response', async () => {
    const taskId = await seedWorkflowTask(db, tenantId, { users: [user.user_id] });

    // Hold the row until both submits are waiting on it, so they are certain to overlap.
    const blocker = await db.transaction();
    let submits: Promise<PromiseSettledResult<unknown>[]>;
    try {
      await blocker('workflow_tasks').where({ tenant: tenantId, task_id: taskId }).forUpdate().first();
      submits = Promise.allSettled(
        ['first', 'second'].map((answer) =>
          submitTaskFormForApi(user, tenantId, { taskId, formData: { answer } }),
        ),
      );
      await vi.waitFor(async () => expect(await blockedBackends(db)).toBe(2), { timeout: 10_000, interval: 50 });
    } finally {
      await blocker.commit();
    }

    const results = await submits!;
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0].reason.message).toMatch(/cannot be completed/);

    const winner = results[0].status === 'fulfilled' ? 'first' : 'second';
    const task = await db('workflow_tasks').where({ tenant: tenantId, task_id: taskId }).first();
    expect(task.response_data).toEqual({ answer: winner });
    const history = await db('workflow_task_history').where({ tenant: tenantId, task_id: taskId });
    expect(history).toHaveLength(1);
  });
});
