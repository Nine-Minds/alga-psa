/**
 * SLA correction accountability, T001 (ee/docs/plans/2026-11-17-sla-correction-accountability).
 *
 * The guard for correcting a ticket's SLA needs the dedicated `ticket:correct_sla` permission AND access to the
 * specific ticket. Real database, real RBAC rows, real authorization kernel and bundle service: nothing is mocked.
 *
 * The tenant is provisioned the way the reconciliation migration provisions an existing tenant
 * (`reconcileAllTenants`, the one call `20261201000000_add_ticket_correct_sla_permission.cjs` makes).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createRequire } from 'node:module';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import {
  SLA_CORRECTION_DENIED_MESSAGE,
  authorizeTicketSlaCorrection,
  canCorrectTicketSla,
} from '@alga-psa/authorization/slaCorrectionAuthorization';

const require = createRequire(import.meta.url);
const { reconcileAllTenants } = require('../../../../migrations/utils/permissions/reconcileTenants.cjs');

const HOOK_TIMEOUT = 240_000;
const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };

describe('SLA correction guard: ticket:correct_sla combined with ticket access', () => {
  let db: Knex;
  let tenant: string;
  let otherTenant: string;
  const mark = uuidv4().slice(0, 8);
  const ids = {
    client: uuidv4(), board: uuidv4(), status: uuidv4(), priority: uuidv4(),
    assignedTicket: uuidv4(), foreignTicket: uuidv4(), otherTenantTicket: uuidv4(),
    manager: '', reader: '', technician: '', scopedManager: '', other: '', portalUser: '',
  };
  const roleIds: Record<string, string> = {};

  const asUser = (userId: string, userType: 'internal' | 'client' = 'internal') =>
    ({ user_id: userId, user_type: userType, tenant } as any);
  const guard = (userId: string, ticketId: string, userType: 'internal' | 'client' = 'internal') =>
    db.transaction((trx) => authorizeTicketSlaCorrection({ trx, tenant, user: asUser(userId, userType), ticketId }));

  async function insertRole(inTenant: string, roleName: string, msp: boolean): Promise<string> {
    const roleId = uuidv4();
    await db('roles').insert({ tenant: inTenant, role_id: roleId, role_name: roleName, msp, client: !msp });
    return roleId;
  }

  async function seedTicketPrerequisites(inTenant: string, createdBy: string, suffix: string) {
    const scope = { client: uuidv4(), board: uuidv4(), status: uuidv4(), priority: uuidv4() };
    await db('clients').insert({ tenant: inTenant, client_id: scope.client, client_name: `SLA Correction Client ${suffix}`, billing_cycle: 'monthly', is_tax_exempt: false });
    await db('boards').insert({ tenant: inTenant, board_id: scope.board, board_name: `Support ${suffix}`, is_default: true, is_inactive: false });
    await db('priorities').insert({ tenant: inTenant, priority_id: scope.priority, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: createdBy });
    await db('statuses').insert({ tenant: inTenant, status_id: scope.status, board_id: scope.board, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: createdBy });
    return scope;
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    tenant = await createTenant(db, `SLA correction authz ${mark}`);
    otherTenant = await createTenant(db, `SLA correction authz other ${mark}`);

    // The default roles a PSA tenant carries; `Manager` is the service-manager role older tenants still have.
    for (const [name, msp] of [['Admin', true], ['Manager', true], ['Technician', true], ['Admin', false]] as const) {
      roleIds[`${msp ? 'msp' : 'client'}:${name}`] = await insertRole(tenant, name, msp);
    }
    await insertRole(otherTenant, 'Admin', true);
    await insertRole(otherTenant, 'Admin', false);

    // Provision both tenants exactly as the migration provisions an existing tenant.
    for (const tenantId of [tenant, otherTenant]) {
      const summary = await reconcileAllTenants(db, {
        label: 'sla-correction-authz-test', tenantId, product: 'psa', onDrift: 'throw', logger: quiet,
      });
      expect(summary.reconciled).toHaveLength(1);
    }

    ids.manager = await createUser(db, tenant, { first_name: 'Sam', last_name: 'Manager' });
    ids.reader = await createUser(db, tenant, { first_name: 'Riley', last_name: 'Reader' });
    ids.technician = await createUser(db, tenant, { first_name: 'Terry', last_name: 'Technician' });
    ids.scopedManager = await createUser(db, tenant, { first_name: 'Scout', last_name: 'Scoped' });
    ids.other = await createUser(db, tenant, { first_name: 'Other', last_name: 'Agent' });
    ids.portalUser = await createUser(db, tenant, { first_name: 'Pat', last_name: 'Portal', user_type: 'client' });

    // A custom role that can read tickets and nothing else.
    const readOnlyRole = await insertRole(tenant, `Ticket Reader ${mark}`, true);
    const ticketRead = await db('permissions')
      .where({ tenant, resource: 'ticket', action: 'read', msp: true }).first('permission_id');
    expect(ticketRead).toBeTruthy();
    await db('role_permissions').insert({ tenant, role_id: readOnlyRole, permission_id: ticketRead.permission_id });

    await db('user_roles').insert([
      { tenant, user_id: ids.manager, role_id: roleIds['msp:Manager'] },
      { tenant, user_id: ids.reader, role_id: readOnlyRole },
      { tenant, user_id: ids.technician, role_id: roleIds['msp:Technician'] },
      // Holds every permission the manager holds; only the record scope differs.
      { tenant, user_id: ids.scopedManager, role_id: roleIds['msp:Manager'] },
      { tenant, user_id: ids.portalUser, role_id: roleIds['client:Admin'] },
    ]);

    const scope = await seedTicketPrerequisites(tenant, ids.other, mark);
    for (const [ticketId, label, assignedTo] of [
      [ids.assignedTicket, 'ASSIGNED', ids.scopedManager],
      [ids.foreignTicket, 'FOREIGN', ids.other],
    ] as const) {
      await db('tickets').insert({
        tenant, ticket_id: ticketId, ticket_number: `SLAC-${mark}-${label}`, title: `Ticket ${label} ${mark}`,
        client_id: scope.client, board_id: scope.board, status_id: scope.status, priority_id: scope.priority,
        entered_by: ids.other, assigned_to: assignedTo,
      });
    }

    const otherUser = await createUser(db, otherTenant, { first_name: 'Else', last_name: 'Where' });
    const otherScope = await seedTicketPrerequisites(otherTenant, otherUser, `${mark}-other`);
    await db('tickets').insert({
      tenant: otherTenant, ticket_id: ids.otherTenantTicket, ticket_number: `SLAC-${mark}-OTHER`, title: `Other tenant ${mark}`,
      client_id: otherScope.client, board_id: otherScope.board, status_id: otherScope.status, priority_id: otherScope.priority,
      entered_by: otherUser, assigned_to: otherUser,
    });

    // The scoped manager's ticket access is narrowed to tickets they own or are assigned.
    const bundle = await createAuthorizationBundle(db, { tenant, name: `own-or-assigned-${mark}`, actorUserId: ids.other });
    for (const action of ['read', 'update']) {
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
        resourceType: 'ticket', action, templateKey: 'own_or_assigned', config: {}, actorUserId: ids.other,
      });
    }
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: ids.other });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: ids.scopedManager, actorUserId: ids.other });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (!db) return;
    for (const tenantId of [tenant, otherTenant].filter(Boolean)) {
      try {
        const { rows } = await db.raw(`SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
          ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
          WHERE c.table_schema = 'public' AND c.column_name = 'tenant'`);
        let pending: string[] = rows.map((r: any) => r.table_name);
        for (let pass = 0; pass < 12 && pending.length; pass++) {
          const blocked: string[] = [];
          for (const table of pending) {
            try { await db.raw('DELETE FROM ?? WHERE tenant = ?::uuid', [table, tenantId]); } catch { blocked.push(table); }
          }
          if (blocked.length === pending.length) break;
          pending = blocked;
        }
        if (pending.length) process.stderr.write(`sla correction authz cleanup left tables: ${pending.join(', ')}\n`);
      } catch (error) {
        process.stderr.write(`sla correction authz cleanup skipped: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    await db.destroy();
  }, HOOK_TIMEOUT);

  it('a migrated tenant carries ticket:correct_sla, granted to Admin and Manager and not to Technician', async () => {
    const permission = await db('permissions').where({ tenant, resource: 'ticket', action: 'correct_sla' }).first();
    expect(permission).toMatchObject({ msp: true, client: false });

    const holders = (await db('role_permissions as rp')
      .join('roles as r', function joinRoles() {
        this.on('r.tenant', 'rp.tenant').andOn('r.role_id', 'rp.role_id');
      })
      .where({ 'rp.tenant': tenant, 'rp.permission_id': permission.permission_id })
      .select('r.role_name', 'r.msp')).map((row: any) => `${row.msp ? 'msp' : 'client'}:${row.role_name}`).sort();
    expect(holders).toEqual(['msp:Admin', 'msp:Manager']);

    // Reconciling again writes nothing: the provisioning is idempotent.
    const again = await reconcileAllTenants(db, {
      label: 'sla-correction-authz-test', tenantId: tenant, product: 'psa', onDrift: 'throw', logger: quiet,
    });
    expect(again.reconciled[0]).toMatchObject({ permissions: 0, grants: 0 });
  });

  it('an authorized service manager passes the guard and gets the ticket row back', async () => {
    await expect(guard(ids.manager, ids.foreignTicket)).resolves.toMatchObject({ ticket_id: ids.foreignTicket });
    expect(await db.transaction((trx) => canCorrectTicketSla({
      trx, tenant, user: asUser(ids.manager), ticketId: ids.foreignTicket,
    }))).toBe(true);
  });

  it('a user with ticket read only is refused', async () => {
    await expect(guard(ids.reader, ids.foreignTicket)).rejects.toThrow(SLA_CORRECTION_DENIED_MESSAGE);
    expect(await db.transaction((trx) => canCorrectTicketSla({
      trx, tenant, user: asUser(ids.reader), ticketId: ids.foreignTicket,
    }))).toBe(false);
  });

  it('a technician who can update the ticket but lacks the dedicated permission is refused', async () => {
    await expect(guard(ids.technician, ids.foreignTicket)).rejects.toThrow(SLA_CORRECTION_DENIED_MESSAGE);
  });

  it('an otherwise privileged user is refused on a ticket outside their ticket scope, and allowed inside it', async () => {
    // Same role as the authorized manager; the record policy excludes the foreign ticket.
    await expect(guard(ids.scopedManager, ids.foreignTicket)).rejects.toThrow('Ticket not found');
    // Indistinguishable from a ticket that does not exist.
    await expect(guard(ids.scopedManager, uuidv4())).rejects.toThrow('Ticket not found');
    await expect(guard(ids.scopedManager, ids.assignedTicket)).resolves.toMatchObject({ ticket_id: ids.assignedTicket });
  });

  it('never reaches a ticket of another tenant', async () => {
    await expect(guard(ids.manager, ids.otherTenantTicket)).rejects.toThrow('Ticket not found');
  });

  it('refuses a client-portal user whatever roles they hold', async () => {
    await expect(guard(ids.portalUser, ids.foreignTicket, 'client')).rejects.toThrow(SLA_CORRECTION_DENIED_MESSAGE);
  });
});
