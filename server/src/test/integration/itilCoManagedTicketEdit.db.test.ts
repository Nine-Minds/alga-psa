/**
 * T175 (behaviour) — F095 of `ee/plans/2026-11-21-itil-remediation` (`priority-pickers`).
 *
 * The co-managed ticket editor, against real Postgres: the priority picklist a collaborator is
 * offered holds only the family of the ticket's board (R3), and a patch naming a priority of the
 * other family is refused — the editor never offers what the write would reject.
 *
 * Fixture: one sponsor MSP, one co-managed customer workspace with two scoped boards (one with
 * the tenant's own priorities, one with the ITIL priorities) and a ticket on each.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, expect, it } from 'vitest';

import {
  editCoManagedTicket,
  searchCoManagedTicketEditOptions,
  type CoManagedSessionActor,
  type CoManagedSharedResource,
} from '@alga-psa/co-managed';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const describeDb = await describeWithDb();

describeDb('co-managed ticket edit respects the board priority family', { shuffle: false }, () => {
  let db: Knex;
  let msp: string;
  let customer: string;
  let relationshipId: string;
  let admin: CoManagedSessionActor;
  /** The sponsor-side technician: shared work is always driven from the MSP side. */
  let tech: CoManagedSessionActor;
  let ownBoard: string;
  let itilBoard: string;
  let ownTicket: string;
  let itilTicket: string;
  let ownPriorities: Array<{ id: string; name: string }>;
  let itilPriorities: Array<{ id: string; name: string }>;

  async function actorFor(tenant: string, permissions: Array<[string, string]>) {
    const userId = await createUser(db, tenant, { user_type: 'internal' });
    const roleId = randomUUID();
    await db('roles').insert({ tenant, role_id: roleId, role_name: `role-${roleId.slice(0, 8)}`, msp: true, client: false });
    for (const [resource, action] of permissions) {
      const permissionId = randomUUID();
      await db('permissions').insert({ tenant, permission_id: permissionId, resource, action, msp: true, client: false });
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
    await db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    const sessionId = randomUUID();
    await db('sessions').insert({ tenant, session_id: sessionId, user_id: userId, expires_at: new Date(Date.now() + 3_600_000), created_at: new Date() });
    return { kind: 'session', tenant, userId, sessionId } as CoManagedSessionActor;
  }

  const resource = (ticketId: string): CoManagedSharedResource => ({
    tenant: customer,
    relationshipId,
    kind: 'ticket',
    id: ticketId,
  });

  const priorityOptions = (ticketId: string) =>
    searchCoManagedTicketEditOptions(db, tech, resource(ticketId), { field: 'priority_id' });

  /** Apply the admitted patch the way the canonical engine would. */
  const applyPatch = async (context: any, patch: Record<string, unknown>) => {
    await context.assertWriteAuthority(context.trx);
    await context.trx('tickets').where({ tenant: customer, ticket_id: context.resource.id }).update(patch);
  };

  beforeAll(async () => {
    process.env.FORCE_CAPABILITIES = 'co-managed:on';
    db = await createTestDbConnection({ databaseName: 'itil_comanaged_edit_test' });

    msp = await createTenant(db, 'Sponsor MSP', { productCode: 'psa' });
    const mspBoard = randomUUID();
    await db('boards').insert({ tenant: msp, board_id: mspBoard, board_name: 'Escalations', is_inactive: false });
    tech = await actorFor(msp, [['ticket', 'read'], ['ticket', 'update']]);

    customer = await createTenant(db, 'Customer workspace', { productCode: 'co_managed' });
    const customerClient = await createClient(db, customer, 'Customer client');
    const sponsorClient = await createClient(db, msp, 'Sponsor client');
    admin = await actorFor(customer, [['ticket', 'read'], ['ticket', 'update'], ['co_management', 'manage']]);

    ownBoard = randomUUID();
    itilBoard = randomUUID();
    await db('boards').insert([
      { tenant: customer, board_id: ownBoard, board_name: 'Own Work', is_inactive: false, category_type: 'custom', priority_type: 'custom' },
      { tenant: customer, board_id: itilBoard, board_name: 'ITIL Desk', is_inactive: false, category_type: 'itil', priority_type: 'itil' },
    ]);

    const ownStatus = randomUUID();
    const itilStatus = randomUUID();
    await db('statuses').insert([
      { tenant: customer, status_id: ownStatus, name: 'Open', status_type: 'ticket', item_type: 'ticket', board_id: ownBoard, order_number: 1, is_closed: false },
      { tenant: customer, status_id: itilStatus, name: 'Open', status_type: 'ticket', item_type: 'ticket', board_id: itilBoard, order_number: 1, is_closed: false },
    ]);

    // Both families, as priorities are tenant-wide in two families (R3).
    ownPriorities = [
      { id: randomUUID(), name: 'Own Low' },
      { id: randomUUID(), name: 'Own High' },
    ];
    await db('priorities').insert(
      ownPriorities.map((priority, index) => ({
        tenant: customer,
        priority_id: priority.id,
        priority_name: priority.name,
        order_number: index + 1,
        item_type: 'ticket',
        is_from_itil_standard: index === 0 ? null : false,
      }))
    );

    const standardItil = await db('standard_priorities')
      .where({ is_itil_standard: true, item_type: 'ticket' })
      .orderBy('itil_priority_level', 'asc')
      .select('priority_name', 'order_number', 'itil_priority_level');
    expect(standardItil.length).toBeGreaterThan(0);
    itilPriorities = standardItil.map((row: any) => ({ id: randomUUID(), name: row.priority_name }));
    await db('priorities').insert(
      standardItil.map((row: any, index: number) => ({
        tenant: customer,
        priority_id: itilPriorities[index].id,
        priority_name: row.priority_name,
        order_number: row.order_number,
        item_type: 'ticket',
        is_from_itil_standard: true,
        itil_priority_level: row.itil_priority_level,
      }))
    );

    await db('co_management_relationships').insert({
      tenant: customer, relationship_id: relationshipId = randomUUID(), sponsor_tenant: msp,
      sponsor_client_id: sponsorClient, state: 'active', visibility_mode: 'board_scope',
      escalation_board_id: mspBoard, accepted_by: admin.userId, accepted_at: new Date(),
    });
    await db('co_management_board_scopes').insert([
      { tenant: customer, relationship_id: relationshipId, board_id: ownBoard, can_collaborate: true },
      { tenant: customer, relationship_id: relationshipId, board_id: itilBoard, can_collaborate: true },
    ]);
    await db('co_management_staff_assignments').insert({
      tenant: msp, customer_tenant: customer, relationship_id: relationshipId,
      principal_type: 'user', principal_id: tech.userId, relationship_role: 'technician',
    });

    ownTicket = randomUUID();
    itilTicket = randomUUID();
    await db('tickets').insert([
      {
        tenant: customer, ticket_id: ownTicket, ticket_number: '2001', title: 'Printer down',
        client_id: customerClient, board_id: ownBoard, status_id: ownStatus,
        priority_id: ownPriorities[0].id, is_closed: false, entered_by: admin.userId,
      },
      {
        tenant: customer, ticket_id: itilTicket, ticket_number: '2002', title: 'Mail outage',
        client_id: customerClient, board_id: itilBoard, status_id: itilStatus,
        priority_id: itilPriorities[2].id, is_closed: false, entered_by: admin.userId,
      },
    ]);
  }, 300_000);

  afterAll(async () => {
    delete process.env.FORCE_CAPABILITIES;
    await db?.destroy();
  });

  it('T175: the picklist for a ticket on an ITIL board holds only the ITIL priorities', async () => {
    const { options } = await priorityOptions(itilTicket);
    expect(options.map((option) => option.name).sort()).toEqual(
      itilPriorities.map((priority) => priority.name).sort()
    );
    for (const own of ownPriorities) {
      expect(options.some((option) => option.id === own.id)).toBe(false);
    }
  });

  it("T175: the picklist for a ticket on a custom board holds only the tenant's own priorities", async () => {
    const { options } = await priorityOptions(ownTicket);
    expect(options.map((option) => option.name).sort()).toEqual(
      ownPriorities.map((priority) => priority.name).sort()
    );
    for (const itil of itilPriorities) {
      expect(options.some((option) => option.id === itil.id)).toBe(false);
    }
  });

  it('T175: a patch naming the other family is refused, and one from the board is applied', async () => {
    await expect(
      editCoManagedTicket(db, tech, resource(itilTicket), {
        operationId: randomUUID(),
        expected: { priority_id: itilPriorities[2].id },
        patch: { priority_id: ownPriorities[1].id },
      }, applyPatch)
    ).rejects.toThrow();

    const unchanged = await db('tickets').where({ tenant: customer, ticket_id: itilTicket }).first('priority_id');
    expect(unchanged.priority_id).toBe(itilPriorities[2].id);

    const receipt = await editCoManagedTicket(db, tech, resource(itilTicket), {
      operationId: randomUUID(),
      expected: { priority_id: itilPriorities[2].id },
      patch: { priority_id: itilPriorities[0].id },
    }, applyPatch);
    expect(receipt.operationId).toBeTruthy();

    const updated = await db('tickets').where({ tenant: customer, ticket_id: itilTicket }).first('priority_id');
    expect(updated.priority_id).toBe(itilPriorities[0].id);
  });
});
