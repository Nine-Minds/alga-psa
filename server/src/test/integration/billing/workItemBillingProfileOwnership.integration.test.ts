import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { createBillingPermissionTestUser, createSeatClient, ensureFixtureTenant } from '../../../../test-utils/perSeatFixtures';
import { createBillingProfile, createTicket } from '../../../../test-utils/billingProfileTestHelpers';
import { createContact, createUser } from '../../../../test-utils/testDataFactory';
import { hasPermission } from '@alga-psa/authorization/rbac';
import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { ProjectModel } from '@alga-psa/projects/models';

const testAuth = vi.hoisted(() => ({ user: { user_id: '', user_type: 'internal', tenant: '', roles: [] } }));
const withAuth = vi.hoisted(() => (fn: (...args: any[]) => unknown) =>
  (...args: unknown[]) => fn(testAuth.user, { tenant: testAuth.user.tenant }, ...args));
vi.mock('@alga-psa/auth', async (original) => ({ ...await original<object>(), withAuth }));
vi.mock('@alga-psa/auth/withAuth', async (original) => ({ ...await original<object>(), withAuth }));
vi.mock('@alga-psa/auth/rbac', async (original) => ({ ...await original<object>(), hasPermission: async () => true }));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<object>(), createTenantKnex: async () => ({ knex: db, tenant: tenantId }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const require = createRequire(import.meta.url);
const migration = require('../../../../migrations/20270101160100_enforce_work_item_billing_profile_ownership.cjs') as {
  up: (trx: Knex.Transaction) => Promise<void>;
};

let db: Knex;
let tenantId: string;
let clientId: string;
let otherClientId: string;
let activeProfile: string;
let archivedProfile: string;
let foreignProfile: string;
let directAssignmentStatus: string;

async function createAssignmentProject(billingProfileId: string | null) {
  const projectId = randomUUID();
  const project = () => db('projects').where({ tenant: tenantId, project_id: projectId });
  await project().insert({
    tenant: tenantId, project_id: projectId, project_name: 'Direct profile assignment',
    project_number: projectId, wbs_code: projectId, status: directAssignmentStatus, client_id: clientId,
    billing_profile_id: billingProfileId,
  });
  return { projectId, project };
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection({ recreate: false });
  tenantId = await ensureFixtureTenant(db);
  testAuth.user.tenant = tenantId;
  testAuth.user.user_id = await createBillingPermissionTestUser(db, tenantId);
  ({ clientId } = await createSeatClient(db, tenantId));
  ({ clientId: otherClientId } = await createSeatClient(db, tenantId));
  const fixture = { db, tenantId };
  activeProfile = await createBillingProfile(fixture, clientId, 'Active');
  archivedProfile = await createBillingProfile(fixture, clientId, 'Archived');
  foreignProfile = await createBillingProfile(fixture, otherClientId, 'Other client');
  await db('client_billing_profiles').where({ tenant: tenantId, billing_profile_id: archivedProfile }).update({ is_active: false });
  directAssignmentStatus = randomUUID();
  await db('statuses').insert({
    tenant: tenantId, status_id: directAssignmentStatus, name: 'Direct assignment',
    status_type: 'project', is_closed: false, order_number: 1,
  });
}, 900_000);

afterAll(async () => { await db?.destroy(); });

describe('work item billing profile ownership', () => {
  it('T015 rejects invalid assignments in ticket model creation and updates', async () => {
    const ticketId = await createTicket({ db, tenantId }, {
      clientId, title: 'Billing profile validation', ticketNumber: randomUUID(), billingProfileId: activeProfile,
    });
    const activity = { actor: { actorType: 'system' as const }, source: 'system' };
    await db.transaction(async (trx) => {
      await expect(TicketModel.resolveTicketBillingProfileId(
        { client_id: clientId, billing_profile_id: foreignProfile }, tenantId, trx,
      )).rejects.toThrow('does not belong');
      await expect(TicketModel.updateTicket(ticketId, { billing_profile_id: foreignProfile }, tenantId, trx, activity))
        .rejects.toThrow('does not belong');
      await expect(TicketModel.updateTicket(ticketId, { billing_profile_id: archivedProfile }, tenantId, trx, activity))
        .rejects.toThrow('archived');
      await expect(TicketModel.updateTicket(ticketId, { client_id: otherClientId }, tenantId, trx, activity))
        .resolves.toMatchObject({ client_id: otherClientId, billing_profile_id: null });
    });
  });

  it('T015 rejects foreign and archived profiles on the canonical, cached and REST update paths', async () => {
    const { updateTicket } = await import('../../../../../packages/tickets/src/actions/ticketActions');
    const { updateTicketWithCache } = await import('../../../../../packages/tickets/src/actions/optimizedTicketActions');
    const { TicketService } = await import('server/src/lib/api/services/TicketService');
    const api = new TicketService();
    vi.spyOn(api as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
    const context = { tenant: tenantId, userId: testAuth.user.user_id, user: testAuth.user };
    const boardId = randomUUID();
    const statusId = randomUUID();
    const priorityId = randomUUID();
    await db('boards').insert({ tenant: tenantId, board_id: boardId, board_name: 'Profile ownership' });
    await db('statuses').insert({
      tenant: tenantId, board_id: boardId, status_id: statusId, status_type: 'ticket', name: 'Open', order_number: 0,
    });
    await db('priorities').insert({ tenant: tenantId, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket' });
    const title = 'Rejected REST creation';
    for (const billing_profile_id of [foreignProfile, archivedProfile]) {
      await expect(api.create({
        title, client_id: clientId, board_id: boardId, status_id: statusId, priority_id: priorityId, billing_profile_id,
      }, context)).rejects.toMatchObject({
        details: [{ path: ['billing_profile_id'], message: expect.stringMatching(/does not belong|archived/) }],
      });
    }
    expect(await db('tickets').where({ tenant: tenantId, title })).toEqual([]);
    const canonical = [updateTicket, updateTicketWithCache] as const;
    for (const update of canonical) {
      const id = await createTicket({ db, tenantId }, {
        clientId, title: 'Action ownership', ticketNumber: randomUUID(), billingProfileId: activeProfile,
      });
      await expect(update(id, { billing_profile_id: foreignProfile })).resolves.toMatchObject({ actionError: expect.stringContaining('does not belong') });
      await expect(update(id, { billing_profile_id: archivedProfile })).resolves.toMatchObject({ actionError: expect.stringContaining('archived') });
      expect(await db('tickets').where({ tenant: tenantId, ticket_id: id }).first('billing_profile_id'))
        .toEqual({ billing_profile_id: activeProfile });
      await expect(update(id, { client_id: otherClientId })).resolves.toBe('success');
      expect(await db('tickets').where({ tenant: tenantId, ticket_id: id }).first('billing_profile_id'))
        .toEqual({ billing_profile_id: null });
    }
    const id = await createTicket({ db, tenantId }, {
      clientId, title: 'REST ownership', ticketNumber: randomUUID(), billingProfileId: activeProfile,
    });
    for (const billing_profile_id of [foreignProfile, archivedProfile]) {
      await expect(api.update(id, { billing_profile_id } as never, context)).rejects.toThrow('Validation failed');
    }
    expect(await db('tickets').where({ tenant: tenantId, ticket_id: id }).first('billing_profile_id'))
      .toEqual({ billing_profile_id: activeProfile });
    await expect(api.update(id, { client_id: otherClientId }, context))
      .resolves.toMatchObject({ client_id: otherClientId, billing_profile_id: null });
  }, 60_000);

  it('T016 reports and clears legacy rows, enforces both relationships and is repeatable', async () => {
    await db.transaction(async (trx) => {
      // Temporary tables provide a pre-migration schema without changing the
      // already migrated tables used elsewhere in the test database.
      await trx.raw('CREATE TEMP TABLE client_billing_profiles (tenant uuid, client_id uuid, billing_profile_id uuid) ON COMMIT DROP');
      await trx.raw('CREATE TEMP TABLE tickets (tenant uuid, ticket_id uuid, client_id uuid, billing_profile_id uuid) ON COMMIT DROP');
      await trx.raw('CREATE TEMP TABLE projects (tenant uuid, project_id uuid, client_id uuid, billing_profile_id uuid) ON COMMIT DROP');
      await trx('client_billing_profiles').insert({ tenant: tenantId, client_id: otherClientId, billing_profile_id: foreignProfile });
      const legacy = { tenant: tenantId, client_id: clientId, billing_profile_id: foreignProfile };
      await trx('tickets').insert({ ...legacy, ticket_id: randomUUID() });
      await trx('projects').insert({ ...legacy, project_id: randomUUID() });

      const report = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await migration.up(trx);
        expect(report).toHaveBeenCalledTimes(2);
        await migration.up(trx);
        expect(report).toHaveBeenCalledTimes(2);
      } finally {
        report.mockRestore();
      }

      for (const table of ['tickets', 'projects']) {
        expect(await trx(table).first('billing_profile_id')).toEqual({ billing_profile_id: null });
        await expect(trx.transaction((savepoint) => savepoint(table).insert(legacy)))
          .rejects.toMatchObject({ code: '23503' });
      }
    });
  });

  it('T017 validates project model and REST writes and clears the profile on a move', async () => {
    const { ProjectService } = await import('server/src/lib/api/services/ProjectService');
    const api = new ProjectService();
    await db.transaction(async (trx) => {
      const statusId = randomUUID();
      await trx('statuses').insert({
        tenant: tenantId, status_id: statusId, name: 'Open', status_type: 'project', is_closed: false, order_number: 0,
      });
      const projectNumber = randomUUID();
      const input = {
        client_id: clientId, project_name: 'Ownership', status: statusId,
        wbs_code: projectNumber, project_number: projectNumber,
      };
      const context = { tenant: tenantId, userId: testAuth.user.user_id, user: testAuth.user };
      const create = (billing_profile_id: string) =>
        ProjectModel.create(trx, tenantId, { ...input, billing_profile_id } as Parameters<typeof ProjectModel.create>[2]);
      await expect(create(foreignProfile)).rejects.toThrow('does not belong');
      await expect(api.create({ ...input, billing_profile_id: foreignProfile } as never, { ...context, db: trx }))
        .rejects.toThrow('Validation failed');
      const { project_id } = await create(activeProfile);
      for (const billing_profile_id of [foreignProfile, archivedProfile]) {
        await expect(ProjectModel.update(trx, tenantId, project_id, { billing_profile_id })).rejects.toThrow(/does not belong|archived/);
        await expect(api.update(project_id, { billing_profile_id } as never, { ...context, db: trx }))
          .rejects.toThrow('Validation failed');
      }
      expect(await trx('projects').where({ tenant: tenantId, project_id }).first('billing_profile_id'))
        .toEqual({ billing_profile_id: activeProfile });
      await expect(ProjectModel.update(trx, tenantId, project_id, { client_id: otherClientId }))
        .resolves.toMatchObject({ client_id: otherClientId, billing_profile_id: null });
    });
  }, 60_000);

  it.each([
    { assignment: 'archived', error: /archived/ },
    { assignment: 'foreign', error: /different client|does not belong/ },
    { assignment: 'active', error: null },
    { assignment: 'clear', error: null },
  ] as const)('T017 direct project assignment: $assignment', async ({ assignment, error }) => {
    const { assignProjectBillingProfile } = await import('@alga-psa/billing/actions/billingProfileActions');
    const { projectId, project } = await createAssignmentProject(assignment === 'active' ? null : activeProfile);
    const before = await project().first();
    const billingProfileId = { archived: archivedProfile, foreign: foreignProfile, active: activeProfile, clear: null }[assignment];
    const result = assignProjectBillingProfile({ projectId, billingProfileId });
    if (error) {
      await expect.soft(result).rejects.toThrow(error);
      expect(await project().first()).toEqual(before);
    } else {
      await expect(result).resolves.toEqual({ success: true });
      expect(await project().first('billing_profile_id')).toEqual({ billing_profile_id: billingProfileId });
    }
  });

  it.each(['portal Admin', 'MSP outside client update scope'] as const)(
    'F012 denies profile assignment and clearing to a %s',
    async (principal) => {
      const { assignProjectBillingProfile } = await import('@alga-psa/billing/actions/billingProfileActions');
      const originalUser = testAuth.user;
      const isPortal = principal === 'portal Admin';
      let userId: string;
      if (isPortal) {
        const contactId = await createContact(db, tenantId, clientId, {
          fullName: 'Portal billing administrator', email: `portal-${randomUUID()}@example.com`,
        });
        userId = await createUser(db, tenantId, { user_type: 'client', contact_id: contactId });
        const roleId = randomUUID();
        const permissionId = randomUUID();
        await db('roles').insert({ tenant: tenantId, role_id: roleId, role_name: 'Admin', msp: false, client: true });
        await db('permissions').insert({
          tenant: tenantId, permission_id: permissionId, resource: 'billing', action: 'update', msp: false, client: true,
        });
        await db('role_permissions').insert({ tenant: tenantId, role_id: roleId, permission_id: permissionId });
        await db('user_roles').insert({ tenant: tenantId, user_id: userId, role_id: roleId });
      } else {
        userId = await createUser(db, tenantId);
        const { role_id } = await db('user_roles').where({ tenant: tenantId, user_id: originalUser.user_id }).first('role_id');
        await db('user_roles').insert({ tenant: tenantId, user_id: userId, role_id });
        const actor = { tenant: tenantId, actorUserId: originalUser.user_id };
        const { bundleId, revisionId } = await createAuthorizationBundle(db, { ...actor, name: 'Client update scope' });
        await upsertBundleRule(db, {
          ...actor, bundleId, revisionId, resourceType: 'client', action: 'update', templateKey: 'client_portfolio',
        });
        await publishBundleRevision(db, { ...actor, bundleId, revisionId });
        await db('user_client_portfolios').insert({ tenant: tenantId, user_id: userId, client_id: otherClientId });
        await createBundleAssignment(db, { ...actor, bundleId, targetType: 'user', targetId: userId });
      }

      testAuth.user = { ...originalUser, user_id: userId, user_type: isPortal ? 'client' : 'internal' };
      try {
        expect(await hasPermission(testAuth.user, 'billing', 'update', db)).toBe(true);
        for (const billingProfileId of [activeProfile, null]) {
          const { projectId, project } = await createAssignmentProject(billingProfileId === null ? activeProfile : null);
          const before = await project().first();
          await expect.soft(assignProjectBillingProfile({ projectId, billingProfileId }))
            .rejects.toThrow(isPortal ? /billing update required/ : /access to this client/);
          expect.soft(await project().first()).toEqual(before);
        }
      } finally {
        testAuth.user = originalUser;
      }
    },
  );
});
