// @vitest-environment node
/**
 * T009 (F009) + co-managed removeCore immutable-sheet check (F012):
 *  - admitOperational with a private unshared customer ticket or project_task and blank service_id
 *    returns a miss so native service-required validation applies and no row is created.
 *  - With multiple live relationships where only one grants the ticket/project_task,
 *    admitOperational enumerates all live relationships and admits the shared work.
 *  - Co-managed removeCore rejects deletion of entries on SUBMITTED/APPROVED sheets.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';

const actor = vi.hoisted(() => ({ user: null as any, session: null as any }));
const dbRef = vi.hoisted(() => ({ db: null as any }));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getAppSecret: async () => undefined, getTenantSecret: async () => undefined }),
  getSecret: async (_n: string, e?: string, f = '') => (e ? process.env[e] : undefined) ?? f,
}));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...real,
    getConnection: async () => dbRef.db,
    getAdminConnection: async () => dbRef.db,
    createTenantKnex: async (tenant?: string) => ({ knex: dbRef.db, tenant: tenant ?? actor.user?.tenant }),
  };
});
vi.mock('@alga-psa/auth', async (importOriginal) => {
  const real = await importOriginal<typeof import('@alga-psa/auth')>();
  const { runWithTenant: inTenant } = await import('@alga-psa/db');
  return {
    ...real,
    withAuth: (handler: any) => (...args: any[]) => inTenant(actor.user.tenant, () => handler(actor.user, { tenant: actor.user.tenant }, ...args)),
    getSession: async () => actor.session,
    getApiKeyUserOverride: () => null,
  };
});
vi.mock('@alga-psa/user-composition/actions', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, getCurrentUser: async () => actor.user };
});

import { configureL3cDbEnv, connectL3cDb, seedL3cWorld, cleanupL3cTenants } from './helpers/coManagedL3cFixture';
import { buildTimeFixture, type Session } from './helpers/coManagedTimeFixture';
import { createCoManagedTimeSource, registerCoManagedTimeSource } from '../../lib/co-managed/timeSource';
import { registerCoManagedTimeEntryWorkContributor } from '../../lib/co-managed/timeWorkContext';
import { registerFeatureFlagChecker } from '../../../../packages/core/src/lib/features';
import { clearCapabilityCache } from '../../../../packages/core/src/capability/testing';

let db: Knex;
const tenants: string[] = [];

beforeAll(async () => {
  configureL3cDbEnv();
  process.env.CAPABILITY_CACHE_TTL_MS = '0';
  db = await connectL3cDb();
  dbRef.db = db;
  registerFeatureFlagChecker(async () => true);
  registerCoManagedTimeSource();
  registerCoManagedTimeEntryWorkContributor();
}, 180_000);

afterEach(() => {
  clearCapabilityCache();
  delete process.env.FORCE_CAPABILITIES;
});
afterAll(async () => {
  await cleanupL3cTenants(tenants);
  await db?.destroy().catch(() => undefined);
});

const hooks = {
  actAs: (user: any, session: Session) => {
    actor.user = user;
    actor.session = { session_id: session.sessionId, user: { id: user.user_id, tenant: user.tenant, user_type: user.user_type } };
  },
  loadUser: async (session: Session) => tenantDb(db, session.tenant).table('users').where('user_id', session.userId).first(),
};

async function withTime(work: (f: any) => Promise<void>) {
  const w = await seedL3cWorld(db);
  tenants.push(...w.tenants);
  const escalationBoardId = randomUUID();
  await tenantDb(db, w.sponsor).table('boards').insert({ tenant: w.sponsor, board_id: escalationBoardId, board_name: 'Escalations', is_inactive: false });
  await tenantDb(db, w.customer).table('co_management_relationships').where('relationship_id', w.relationshipId).update({ escalation_board_id: escalationBoardId });
  const customerAdmin: Session = { kind: 'session', tenant: w.customer, userId: w.customerStaff.userId, sessionId: w.customerStaff.sessionId };
  const f: any = await buildTimeFixture(
    db,
    {
      sponsorTenant: w.sponsor,
      customerTenant: w.customer,
      relationshipId: w.relationshipId,
      sponsorClientId: w.sponsorClientId,
      escalationBoardId,
      customerAdmin,
    },
    hooks,
  );
  await work(f);
}

describe.sequential('T009: Co-managed admitOperational requires effective shared grant across live relationships', () => {
  it('returns a miss for private unshared customer ticket and project_task with blank service_id', () =>
    withTime(async (f) => {
      const { saveTimeEntry } = await import('../../../../packages/scheduling/src/actions/timeEntryCrudActions');
      const { isServiceOptionalForWorkItem } = await import('../../../../packages/scheduling/src/actions/timeEntryWorkItemActions');

      // Grant customer admin project read/update as well so local RBAC succeeds on private project_task
      const roleId = randomUUID();
      await f.customer.table('roles').insert({ tenant: f.base.customerTenant, role_id: roleId, role_name: `proj-${roleId}`, description: 't', msp: true, client: false });
      for (const action of ['read', 'update']) {
        const permId = randomUUID();
        await f.customer.table('permissions').insert({ tenant: f.base.customerTenant, permission_id: permId, resource: 'project', action, msp: true, client: false });
        await f.customer.table('role_permissions').insert({ tenant: f.base.customerTenant, role_id: roleId, permission_id: permId });
      }
      await f.customer.table('user_roles').insert({ tenant: f.base.customerTenant, user_id: f.customerPrincipal.userId, role_id: roleId });

      // 1) Private unshared customer ticket
      const privateTicketId = randomUUID();
      const origTicket = await f.customer.table('tickets').where('ticket_id', f.ticketId).first();
      const { title_index: _titleIndex, ...origTicketInsertable } = origTicket;
      await f.customer.table('tickets').insert({
        ...origTicketInsertable,
        ticket_id: privateTicketId,
        ticket_number: `PRIV-${privateTicketId.slice(0, 6)}`,
        title: 'Private unshared ticket',
      });

      await f.as(f.customerPrincipal);
      const source = createCoManagedTimeSource();
      expect(await (isServiceOptionalForWorkItem as any)('ticket', privateTicketId)).toBe(false);

      const privateTicketInput = {
        work_item_type: 'ticket',
        work_item_id: privateTicketId,
        notes: 'private-ticket-attempt',
        service_id: '',
        user_id: f.customerPrincipal.userId,
        billable_duration: 30,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        start_time: '2026-08-08T12:00:00Z',
        end_time: '2026-08-08T12:30:00Z',
      };
      // Co-managed provider must MISS (handled: false) for private unshared customer ticket
      const sourceTicketRes = await source.entries.admit(
        { tenant: f.base.customerTenant, userId: f.customerPrincipal.userId },
        privateTicketInput as any,
      );
      expect(sourceTicketRes).toEqual({ handled: false });

      // Calling saveTimeEntry falls through to native validation (rejects blank service_id) with zero rows created
      await expect((saveTimeEntry as any)(privateTicketInput)).rejects.toThrow(/service_id/i);
      expect(await f.customer.table('time_entries').where({ notes: 'private-ticket-attempt' }).first()).toBeUndefined();

      // 2) Private unshared customer project_task
      const existingProjStatus = await f.customer
        .table('statuses')
        .where({ status_type: 'project' })
        .first('status_id');
      const projStatusId = existingProjStatus?.status_id ?? randomUUID();
      if (!existingProjStatus) {
        await f.customer.table('statuses').insert({ tenant: f.base.customerTenant, status_id: projStatusId, name: 'Active-Priv', status_type: 'project', is_closed: false, is_default: true, order_number: 99 });
      }
      const privateProjectId = randomUUID();
      const privatePhaseId = randomUUID();
      const privateTaskId = randomUUID();
      await f.customer.table('projects').insert({
        tenant: f.base.customerTenant,
        project_id: privateProjectId,
        project_name: 'Private Project',
        client_id: origTicket.client_id,
        status: projStatusId,
        wbs_code: '91',
        project_number: `PP-${privateProjectId.slice(0, 6)}`,
        is_inactive: false,
      });
      await f.customer.table('project_phases').insert({
        tenant: f.base.customerTenant,
        phase_id: privatePhaseId,
        project_id: privateProjectId,
        phase_name: 'Phase 1',
        status: 'active',
        order_number: 1,
        wbs_code: '91.1',
      });
      await f.customer.table('project_tasks').insert({
        tenant: f.base.customerTenant,
        task_id: privateTaskId,
        phase_id: privatePhaseId,
        task_name: 'Private Task',
        wbs_code: '91.1.1',
      });

      expect(await (isServiceOptionalForWorkItem as any)('project_task', privateTaskId)).toBe(false);
      const privateTaskInput = {
        work_item_type: 'project_task',
        work_item_id: privateTaskId,
        notes: 'private-task-attempt',
        service_id: '',
        user_id: f.customerPrincipal.userId,
        billable_duration: 30,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        start_time: '2026-08-08T13:00:00Z',
        end_time: '2026-08-08T13:30:00Z',
      };
      const sourceTaskRes = await source.entries.admit(
        { tenant: f.base.customerTenant, userId: f.customerPrincipal.userId },
        privateTaskInput as any,
      );
      expect(sourceTaskRes).toEqual({ handled: false });
      await expect((saveTimeEntry as any)(privateTaskInput)).rejects.toThrow(/service_id/i);
      expect(await f.customer.table('time_entries').where({ notes: 'private-task-attempt' }).first()).toBeUndefined();
    }));

  it('ignores terminated relationships, admits effectively shared work, and misses once shared grant is revoked', () =>
    withTime(async (f) => {
      const { saveTimeEntry } = await import('../../../../packages/scheduling/src/actions/timeEntryCrudActions');
      const { isServiceOptionalForWorkItem } = await import('../../../../packages/scheduling/src/actions/timeEntryWorkItemActions');

      // Insert an earlier terminated sponsor relationship to confirm admitOperational skips ended relationships
      // and evaluates live active relationships via hasEffectiveSharedGrant.
      const existingRel = await f.customer
        .table('co_management_relationships')
        .where({ relationship_id: f.base.relationshipId })
        .first();
      const decoySponsorTenant = randomUUID();
      tenants.push(decoySponsorTenant);
      await db('tenants').insert({
        tenant: decoySponsorTenant,
        client_name: `Decoy Sponsor ${decoySponsorTenant.slice(0, 6)}`,
        email: `decoy-${decoySponsorTenant.slice(0, 6)}@example.invalid`,
        product_code: 'psa',
      });
      const decoyRelId = randomUUID();
      await f.customer.table('co_management_relationships').insert({
        ...existingRel,
        relationship_id: decoyRelId,
        sponsor_tenant: decoySponsorTenant,
        state: 'terminated',
        ended_at: new Date('2026-01-01T00:00:00Z'),
        visibility_mode: 'escalation_only',
      });

      // Confirm that the shared ticket IS admitted while it has an effective shared grant
      await f.as(f.customerPrincipal);
      expect(await (isServiceOptionalForWorkItem as any)('ticket', f.ticketId)).toBe(true);
      const saved: any = await (saveTimeEntry as any)({
        work_item_type: 'ticket',
        work_item_id: f.ticketId,
        notes: 'multi-rel-operational',
        service_id: '',
        user_id: f.customerPrincipal.userId,
        billable_duration: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        start_time: '2026-08-08T14:00:00Z',
        end_time: '2026-08-08T14:20:00Z',
      });
      expect(saved?.entry_id, JSON.stringify(saved)).toBeTruthy();

      // Now revoke the effective shared grant (switch visibility_mode to escalation_only with no ticket_work grant):
      // admitOperational must miss so operational bypass is impossible without an active shared grant.
      await f.customer
        .table('co_management_relationships')
        .where({ relationship_id: f.base.relationshipId })
        .update({ visibility_mode: 'escalation_only' });
      await f.customer
        .table('co_management_ticket_work')
        .where({ ticket_id: f.ticketId })
        .delete();
      const source = createCoManagedTimeSource();
      const afterRevoke = await source.entries.admit(
        { tenant: f.base.customerTenant, userId: f.customerPrincipal.userId },
        {
          work_item_type: 'ticket',
          work_item_id: f.ticketId,
          notes: 'after-revoke-attempt',
          service_id: '',
          user_id: f.customerPrincipal.userId,
          billable_duration: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          start_time: '2026-08-08T15:00:00Z',
          end_time: '2026-08-08T15:20:00Z',
        } as any,
      );
      expect(afterRevoke).toEqual({ handled: false });
      expect(await (isServiceOptionalForWorkItem as any)('ticket', f.ticketId)).toBe(false);

      // F012: Co-managed removeCore rejects deletion when the entry is attached to an APPROVED sheet
      const periodId = randomUUID();
      const sheetId = randomUUID();
      await f.customer.table('time_periods').insert({
        tenant: f.base.customerTenant,
        period_id: periodId,
        start_date: '2026-08-03',
        end_date: '2026-08-16',
        is_closed: false,
      });
      await f.customer.table('time_sheets').insert({
        tenant: f.base.customerTenant,
        id: sheetId,
        user_id: f.customerPrincipal.userId,
        period_id: periodId,
        approval_status: 'APPROVED',
      });
      await f.customer.table('time_entries').where({ entry_id: saved.entry_id }).update({ time_sheet_id: sheetId });

      await expect(
        db.transaction((trx) =>
          source.entries.removeCore(trx, { tenant: f.base.customerTenant } as any, f.base.customerTenant, saved.entry_id, {}),
        ),
      ).rejects.toThrow(/not editable/i);
      expect(await f.customer.table('time_entries').where({ entry_id: saved.entry_id }).first()).toBeTruthy();
    }));
});
