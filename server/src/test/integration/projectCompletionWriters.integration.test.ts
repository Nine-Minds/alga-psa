/**
 * Project completion dates are recorded by the application, not a database trigger.
 *
 * Against a real database this proves that every writer of `projects.status` records an
 * open-to-closed change exactly once, in its own transaction: the project model (used by project
 * actions and templates), the REST service including its bulk status update, and the AMP workspace
 * importer. Reopening and closing again appends; a change between open statuses, a re-save, a
 * rollback and a concurrent second close do not; callers can never write the column. The
 * migration's backfill is re-runnable and removes the trigger an earlier revision installed.
 *
 * Set PROJECT_COMPLETION_EXISTING_DB to run against an already-migrated database (for example a
 * Citus coordinator built with the combined CE+EE migrations); otherwise a scratch database is built.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { createRequire } from 'node:module';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { ProjectModel } from '@alga-psa/projects/models';
import { getSecret } from '../../lib/utils/getSecret';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { ProjectService } from '@/lib/api/services/ProjectService';
import { WORKSPACE_APPLIERS } from '../../../../packages/jobs/src/lib/migrations/apply/workspaceAppliers';

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

const migration = createRequire(import.meta.url)('../../../migrations/20261217130100_track_project_completions.cjs');
const existingDb = process.env.PROJECT_COMPLETION_EXISTING_DB;
const databaseName = existingDb || `project_completion_${uuidv4().replaceAll('-', '')}`;

let db: Knex;
const tenantId = uuidv4();
const userId = uuidv4();
const clientId = uuidv4();
const planning = uuidv4();
const active = uuidv4();
const done = uuidv4();
const cancelled = uuidv4();

const table = (name: string, conn: Knex | Knex.Transaction = db) => tenantDb(conn, tenantId).table(name);
const completions = async (projectId: string) =>
  ((await table('projects').where({ project_id: projectId }).first('completion_timestamps')).completion_timestamps as Date[]);

let projectCount = 0;
async function newProject(status: string, conn: Knex | Knex.Transaction = db) {
  projectCount += 1;
  return ProjectModel.create(conn, tenantId, {
    project_name: `Brick road ${projectCount}`, client_id: clientId, status, wbs_code: `CMP${projectCount}`,
    project_number: `CMP-${projectCount}`, completion_timestamps: [new Date('2001-01-01')],
  } as any);
}
const setStatus = (projectId: string, status: string, conn: Knex | Knex.Transaction = db) =>
  ProjectModel.update(conn, tenantId, projectId, { status });

describe('project completion writers', () => {
  beforeAll(async () => {
    db = existingDb
      ? knex({ client: 'pg', connection: {
        host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER_ADMIN || 'postgres', password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: existingDb,
      }, pool: { min: 2, max: 10 } })
      : await createTestDbConnection({ databaseName });
    await tenantDb(db, tenantId).unscoped('tenants', 'test fixture creates its tenant')
      .insert({ tenant: tenantId, client_name: 'Oz completions', email: `oz-${tenantId.slice(0, 8)}@example.com` });
    await table('users').insert({ tenant: tenantId, user_id: userId, username: `oz-${tenantId.slice(0, 8)}`, hashed_password: 'x', email: `wizard-${tenantId.slice(0, 8)}@example.com` });
    await table('clients').insert({ tenant: tenantId, client_id: clientId, client_name: 'Emerald City' });
    await table('next_number').insert({ tenant: tenantId, entity_type: 'PROJECT', last_number: 0, initial_value: 1, prefix: 'PRJ', padding_length: 4 });
    await table('statuses').insert([
      [planning, 'Planning', false, true], [active, 'Active', false, false],
      [done, 'Done', true, false], [cancelled, 'Cancelled', true, false],
    ].map(([status_id, name, is_closed, is_default], index) => ({
      tenant: tenantId, status_id, name, status_type: 'project', item_type: null,
      is_closed, is_default, order_number: index + 1, created_by: userId,
    })));
    // generateNextWbsCode numbers new projects after the highest numeric code.
    await table('projects').insert({ tenant: tenantId, project_id: uuidv4(), project_name: 'Baseline', client_id: clientId, status: planning, wbs_code: '1', project_number: 'CMP-0' });
  }, 600_000);

  afterAll(async () => {
    if (existingDb) {
      for (const name of ['project_status_mappings', 'project_phases', 'projects', 'next_number', 'statuses', 'clients', 'users']) await table(name).del();
      await tenantDb(db, tenantId).unscoped('workflow_runtime_events', 'test cleanup').where({ tenant: tenantId }).del();
      await tenantDb(db, tenantId).unscoped('tenants', 'test cleanup').where({ tenant: tenantId }).del();
    }
    await db?.destroy();
    if (existingDb) return;
    const admin = knex({ client: 'pg', connection: {
      host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: 'postgres',
    }, pool: { min: 0, max: 1 } });
    try { await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]); } finally { await admin.destroy(); }
  });

  it('project model: starts empty, records each open-to-closed change, ignores caller values', async () => {
    const open = await newProject(planning);
    expect(await completions(open.project_id)).toEqual([]);
    const closed = await newProject(done);
    expect(await completions(closed.project_id)).toHaveLength(1);

    await setStatus(open.project_id, active);
    expect(await completions(open.project_id)).toEqual([]);
    await setStatus(open.project_id, done);
    expect(await completions(open.project_id)).toHaveLength(1);
    await setStatus(open.project_id, done);
    await setStatus(open.project_id, cancelled);
    expect(await completions(open.project_id)).toHaveLength(1);
    await setStatus(open.project_id, active);
    expect(await completions(open.project_id)).toHaveLength(1);
    await setStatus(open.project_id, done);
    const twice = await completions(open.project_id);
    expect(twice).toHaveLength(2);
    expect(new Date(twice[1]).getTime()).toBeGreaterThanOrEqual(new Date(twice[0]).getTime());

    await ProjectModel.update(db, tenantId, open.project_id, { project_name: 'Renamed', completion_timestamps: [] } as any);
    await ProjectModel.update(db, tenantId, open.project_id, { status: active, completion_timestamps: [new Date('2001-01-01')] } as any);
    expect(await completions(open.project_id)).toEqual(twice);
  });

  it('a copied project does not inherit completions', async () => {
    const source = await newProject(done);
    const { project_id: _id, completion_timestamps, ...copy } = await table('projects').where({ project_id: source.project_id }).first();
    expect(completion_timestamps).toHaveLength(1);
    const clone = await ProjectModel.create(db, tenantId, { ...copy, status: planning, wbs_code: 'CLONE', project_number: 'CLONE-1', completion_timestamps } as any);
    expect(await completions(clone.project_id)).toEqual([]);
  });

  it('rolls back with the status change', async () => {
    const project = await newProject(planning);
    await expect(db.transaction(async (trx) => {
      await setStatus(project.project_id, done, trx);
      expect(await completions2(trx, project.project_id)).toHaveLength(1);
      throw new Error('curtain pulled back');
    })).rejects.toThrow('curtain pulled back');
    expect(await completions(project.project_id)).toEqual([]);
  });

  it('serializes concurrent closes on the project row', async () => {
    const project = await newProject(planning);
    const first = await db.transaction();
    const second = await db.transaction();
    try {
      await setStatus(project.project_id, done, first);
      const blocked = setStatus(project.project_id, cancelled, second);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await first.commit();
      await blocked;
      await second.commit();
    } finally {
      if (!first.isCompleted()) await first.rollback();
      if (!second.isCompleted()) await second.rollback();
    }
    expect(await completions(project.project_id)).toHaveLength(1);
  });

  it('REST service: create, update and bulk status update', async () => {
    const service = new ProjectService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
    const context = { tenant: tenantId, userId };
    const created = await service.createProject({ project_name: 'API closed', client_id: clientId, status: done, completion_timestamps: [] } as any, context);
    expect(await completions(created.project_id)).toHaveLength(1);
    const open = await service.createProject({ project_name: 'API open', client_id: clientId } as any, context);
    expect(await completions(open.project_id)).toEqual([]);
    await service.update(open.project_id, { status: 'Active' } as any, context);
    expect(await completions(open.project_id)).toEqual([]);
    await service.update(open.project_id, { status: done } as any, context);
    expect(await completions(open.project_id)).toHaveLength(1);
    await service.bulkStatusUpdate([open.project_id, created.project_id], planning, context);
    await service.bulkStatusUpdate([open.project_id, created.project_id], 'Done', context);
    expect(await completions(open.project_id)).toHaveLength(2);
    expect(await completions(created.project_id)).toHaveLength(2);
  });

  it('AMP import: a project imported closed records the import, an open one starts empty', async () => {
    const references: Record<string, string> = { 'state-closed': done, 'state-open': planning, org: clientId };
    const context = { tenant: tenantId, actorUserId: userId, resolveReference: async (_trx: unknown, _type: unknown, id: string) => references[id] ?? null,
      columns: (trx: Knex, name: string) => trx(name).columnInfo() };
    const imported = await db.transaction(async (trx) => {
      const applied = [];
      for (const state of ['state-closed', 'state-open']) {
        applied.push(await WORKSPACE_APPLIERS.projects.apply(trx, context as any,
          { name: `Imported ${state}`, state_package_record_id: state, organization_package_record_id: 'org' }));
      }
      return applied;
    });
    expect(await completions(imported[0].targetEntityId)).toHaveLength(1);
    expect(await completions(imported[1].targetEntityId)).toEqual([]);
  });

  it('migration: removes the legacy trigger, backfills retained events and can run again', async () => {
    const reopened = await newProject(planning);
    const recovered = await newProject(planning);
    const recorded = await newProject(planning);
    await setStatus(recorded.project_id, done);
    const [recordedAt] = await completions(recorded.project_id);
    const event = (projectId: string, previousStatus: string, newStatus: string, changedAt: Date) => ({
      tenant: tenantId, event_id: uuidv4(), event_name: 'PROJECT_STATUS_CHANGED',
      payload: { projectId, previousStatus, newStatus, changedAt: changedAt.toISOString() },
    });
    const events = tenantDb(db, tenantId).unscoped('workflow_runtime_events', 'test seeds retained events');
    await events.insert([
      event(recovered.project_id, active, done, new Date('2026-03-01T10:00:00Z')),
      event(recovered.project_id, active, done, new Date('2026-03-01T10:00:00Z')),
      event(reopened.project_id, done, active, new Date('2026-03-02T10:00:00Z')),
      event(recorded.project_id, planning, done, new Date(new Date(recordedAt).getTime() + 5_000)),
    ]);
    if (!existingDb) {
      await db.raw(`CREATE OR REPLACE FUNCTION record_project_completion() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql`);
      await db.raw('CREATE TRIGGER projects_record_completion BEFORE UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION record_project_completion()');
    }
    await migration.up(db);
    await migration.up(db);
    expect((await db.raw("SELECT 1 FROM pg_trigger WHERE tgname = 'projects_record_completion'")).rows).toEqual([]);
    expect((await db.raw("SELECT 1 FROM pg_proc WHERE proname = 'record_project_completion'")).rows).toEqual([]);
    expect((await completions(recovered.project_id)).map((at) => new Date(at).toISOString())).toEqual(['2026-03-01T10:00:00.000Z']);
    expect(await completions(reopened.project_id)).toEqual([]);
    expect(await completions(recorded.project_id)).toHaveLength(1);
  });
});

async function completions2(trx: Knex.Transaction, projectId: string) {
  return (await table('projects', trx).where({ project_id: projectId }).first('completion_timestamps')).completion_timestamps as Date[];
}
