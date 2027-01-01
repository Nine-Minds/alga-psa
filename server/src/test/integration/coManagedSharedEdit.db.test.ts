/**
 * CM L3b1 deploy-fix round: real-Postgres checks that
 *  - the ticket screen summary carries responsibility / work revision, so the
 *    escalate and hand-back affordances follow the handoff state machine, and
 *  - a shared (MSP-side) ticket edit persists on a fully migrated schema with a
 *    qualified audit row (actor_reference_id set, actor_user_id null).
 *
 * Fixture: one sponsor MSP (psa) with a technician, one customer workspace
 * (co_managed) with a scoped board. Each run uses its own scratch database.
 * The tests run in order and share state.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Knex } from 'knex';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({ db: null as any, actor: null as any, user: null as any }));

vi.mock('@alga-psa/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (fn: any) => (...args: any[]) => fn(holder.user, { tenant: holder.actor.tenant }, ...args),
}));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: holder.db, tenant: holder.actor.tenant }),
}));
vi.mock('@/lib/co-managed/browserActor', () => ({ coManagedBrowserActor: async () => holder.actor }));
vi.mock('../../lib/co-managed/browserActor', () => ({ coManagedBrowserActor: async () => holder.actor }));

import {
  escalateCoManagedTicket,
  getCoManagedTicketScreen,
  listCoManagedCustomerTickets,
  replaceCoManagedSlaPriorityMappings,
  getCoManagedTicketEditor,
  getCoManagedSharedTicketDetails,
  handBackCoManagedTicket,
  type CoManagedSessionActor,
  type CoManagedSharedResource,
} from '@alga-psa/co-managed';
import { withCoManagedSharedWork } from '@alga-psa/co-managed/sharedWork';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const describeDb = await describeWithDb();

describeDb('co-managed screen state and shared edit on real Postgres', { shuffle: false }, () => {
  let db: Knex;
  let msp: string;
  let customer: string;
  let relationshipId: string;
  let ticketId: string;
  let openStatus: string;
  let progressStatus: string;
  let closedStatus: string;
  let admin: CoManagedSessionActor;
  let tech: CoManagedSessionActor;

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
    await db('sessions').insert({ tenant, session_id: sessionId, user_id: userId, expires_at: new Date(Date.now() + 3600_000), created_at: new Date() });
    return { kind: 'session', tenant, userId, sessionId } as CoManagedSessionActor;
  }

  const resource = (): CoManagedSharedResource => ({ tenant: customer, relationshipId, kind: 'ticket', id: ticketId });
  const screen = (actor: CoManagedSessionActor) => getCoManagedTicketScreen(db, actor, resource());
  const handoff = (expectedRevision: number) => ({ operationId: randomUUID(), expectedRevision, note: 'shared IT note' });

  beforeAll(async () => {
    process.env.FORCE_CAPABILITIES = 'co-managed:on';
    db = await createTestDbConnection({ databaseName: 'l3b1_shared_edit_test' });
    holder.db = db;
    msp = await createTenant(db, 'Sponsor MSP', { productCode: 'psa' });
    const mspBoard = randomUUID();
    await db('boards').insert({ tenant: msp, board_id: mspBoard, board_name: 'Escalations', is_inactive: false });
    tech = await actorFor(msp, [['ticket', 'read'], ['ticket', 'update']]);

    customer = await createTenant(db, 'Customer', { productCode: 'co_managed' });
    const customerClient = await createClient(db, customer, 'Customer client');
    const sponsorClient = await createClient(db, msp, 'Sponsor client');
    admin = await actorFor(customer, [['ticket', 'read'], ['ticket', 'update'], ['co_management', 'manage']]);
    relationshipId = randomUUID();
    const board = randomUUID();
    await db('boards').insert({ tenant: customer, board_id: board, board_name: 'Scoped' });
    openStatus = randomUUID(); progressStatus = randomUUID(); closedStatus = randomUUID();
    await db('statuses').insert([
      { tenant: customer, status_id: openStatus, name: 'Open', status_type: 'ticket', item_type: 'ticket', board_id: board, order_number: 1, is_closed: false },
      { tenant: customer, status_id: progressStatus, name: 'In progress', status_type: 'ticket', item_type: 'ticket', board_id: board, order_number: 2, is_closed: false },
      { tenant: customer, status_id: closedStatus, name: 'Closed', status_type: 'ticket', item_type: 'ticket', board_id: board, order_number: 3, is_closed: true },
    ]);
    const priority = randomUUID();
    await db('priorities').insert({ tenant: customer, priority_id: priority, priority_name: 'Normal', order_number: 1 });
    await db('co_management_relationships').insert({
      tenant: customer, relationship_id: relationshipId, sponsor_tenant: msp, sponsor_client_id: sponsorClient,
      state: 'active', visibility_mode: 'board_scope', escalation_board_id: mspBoard, accepted_by: admin.userId, accepted_at: new Date(),
    });
    await db('co_management_board_scopes').insert({ tenant: customer, relationship_id: relationshipId, board_id: board, can_collaborate: true });
    await db('co_management_staff_assignments').insert({ tenant: msp, customer_tenant: customer, relationship_id: relationshipId,
      principal_type: 'user', principal_id: tech.userId, relationship_role: 'technician' });
    ticketId = randomUUID();
    await db('tickets').insert({ tenant: customer, ticket_id: ticketId, ticket_number: '1001', title: 'Printer down', client_id: customerClient,
      board_id: board, status_id: openStatus, priority_id: priority, is_closed: false, entered_by: admin.userId });
  }, 300_000);

  afterAll(async () => {
    delete process.env.FORCE_CAPABILITIES;
    await db?.destroy();
  });

  it('before any escalation the customer can escalate: responsibility customer, work revision 0', async () => {
    const s = await screen(admin);
    expect(s.summary.fields.responsibility).toBe('customer');
    expect(s.summary.fields.work_revision).toBe(0);
    expect(s.summary.fields.explicit_grant_active).toBe(false);
    expect(s.canEscalate).toBe(true);
    expect(s.canHandBack).toBe(false);
  });

  it('T011 and T013 use the admitted organization projection in list and detail envelopes', async () => {
    const organization = (await db('tenants').where({ tenant: customer }).first('client_name')).client_name;
    const visibleList = await listCoManagedCustomerTickets(db, tech);
    expect(visibleList.rows.find(row => row.resource.id === ticketId)?.customerName).toBe(organization);
    expect(await screen(tech)).toMatchObject({ customerName: organization, summary: { customerName: organization } });

    for (const redactedFields of [['client_name'], ['tenants'], ['tenants.client_name'], ['customerName'], ['*']]) {
      await db('co_management_relationships').where({ tenant: customer, relationship_id: relationshipId }).update({ redacted_fields: redactedFields });
      const list = await listCoManagedCustomerTickets(db, tech);
      const serializedList = JSON.stringify(list);
      expect(serializedList).not.toContain(organization);
      expect(list.rows.find(row => row.resource.id === ticketId)?.customerName).toBe('');
      const queries: string[] = [];
      const record = ({ sql }: { sql: string }) => queries.push(sql);
      db.on('query', record);
      const detail = await screen(tech).finally(() => db.removeListener('query', record));
      expect(queries.some(sql => sql.includes('"tenants"') && sql.includes('"client_name"'))).toBe(false);
      expect(JSON.stringify(detail)).not.toContain(organization);
      expect(detail).toMatchObject({ customerName: null, summary: { customerName: null } });
      expect((await getCoManagedSharedTicketDetails(db, tech, resource())).fields).not.toHaveProperty('client');
    }
    await db('co_management_relationships').where({ tenant: customer, relationship_id: relationshipId }).update({ redacted_fields: [] });
  });

  it('after escalation responsibility is msp and the MSP can hand back; the customer can take back', async () => {
    await escalateCoManagedTicket(db, admin, resource(), handoff(0));
    const customerScreen = await screen(admin);
    expect(customerScreen.summary.fields).toMatchObject({ responsibility: 'msp', work_revision: 1, explicit_grant_active: true });
    expect(customerScreen.canEscalate).toBe(false);
    expect(customerScreen.canHandBack).toBe(true);
    const mspScreen = await screen(tech);
    expect(mspScreen.summary.fields.responsibility).toBe('msp');
    expect(mspScreen.canHandBack).toBe(true);
    expect(mspScreen.canEscalate).toBe(false);
  });

  const refusalMessage = 'Sharing settings refused this.';
  const refused = { actionError: refusalMessage };

  /** `loadFrom` differs from `target` only when the target is deliberately not loadable. */
  async function sharedSaveSource(target = resource(), loadFrom = target) {
    holder.actor = tech;
    holder.user = { user_id: tech.userId, tenant: msp, user_type: 'internal', roles: [] };
    const { checkSharedTicketClosureAction, saveSharedTicketEditAction } = await import('@/lib/actions/coManagedTicketEditActions');
    const { createCoManagedSharedTicketDataSource } = await import('@/lib/co-managed/sharedTicketDataSource');
    const editor = await getCoManagedTicketEditor(db, tech, loadFrom);
    const { summary } = await getCoManagedTicketScreen(db, tech, loadFrom);
    return createCoManagedSharedTicketDataSource({ ...summary, resource: target }, '/back', {
      edit: {
        editableFields: editor.editableFields,
        baselines: editor.values,
        checkClosure: (statusId, pending) => checkSharedTicketClosureAction(target, statusId, pending),
        save: request => saveSharedTicketEditAction(target, request),
        newOperationId: randomUUID,
        sharingRefusalMessage: () => refusalMessage,
      },
    });
  }

  it('a shared open-to-open batch passes preflight and persists with a qualified audit row', async () => {
    const source = await sharedSaveSource();
    expect(await source.closeRules.checkTicketClosure(ticketId, progressStatus)).toEqual({
      wouldClose: false, allowed: true, failures: [], canOverride: false,
    });
    expect(await source.ticket.updateTicketWithCache(ticketId, { status_id: progressStatus })).toBe('success');
    const ticket = await db('tickets').where({ tenant: customer, ticket_id: ticketId }).first('status_id');
    expect(ticket.status_id).toBe(progressStatus);
    const audit = await db('ticket_audit_logs').where({ tenant: customer, ticket_id: ticketId }).whereNotNull('actor_reference_id').first();
    expect(audit).toBeTruthy();
    expect(audit.actor_user_id).toBeNull();
    expect(audit.actor_organization_name).toBeTruthy();
    const reference = await db('collaboration_actor_references').where({ tenant: customer, actor_reference_id: audit.actor_reference_id }).first();
    expect(reference).toMatchObject({ actor_tenant: msp, actor_user_id: tech.userId });
  });

  it('enforces customer close rules and evaluates pending classification before the native write', async () => {
    const ticket = db('tickets').where({ tenant: customer, ticket_id: ticketId });
    const { board_id } = await ticket.clone().first('board_id');
    const category = randomUUID();
    await db('categories').insert({ tenant: customer, category_id: category, category_name: 'Hardware', board_id, created_by: admin.userId });
    await db('board_close_rules').insert({ tenant: customer, board_id, required_fields: JSON.stringify(['category_id']) });
    const source = await sharedSaveSource();
    expect(await source.closeRules.checkTicketClosure(ticketId, closedStatus)).toMatchObject({
      wouldClose: true, allowed: false, canOverride: false,
    });
    await expect(source.ticket.updateTicketWithCache(ticketId, { status_id: closedStatus }, { overrideCloseRules: true }))
      .rejects.toMatchObject({ code: 'closeRules' });
    expect(await ticket.clone().first('status_id', 'is_closed')).toEqual({ status_id: progressStatus, is_closed: false });

    const changes = { status_id: closedStatus, category_id: category };
    expect(await source.closeRules.checkTicketClosure(ticketId, closedStatus, { category_id: category })).toEqual({
      wouldClose: true, allowed: true, failures: [], canOverride: false,
    });
    expect(await source.ticket.updateTicketWithCache(ticketId, changes)).toBe('success');
    expect(await ticket.clone().first('status_id', 'is_closed', 'category_id', 'closed_at')).toMatchObject({
      status_id: closedStatus, is_closed: true, category_id: category, closed_at: expect.any(Date),
    });
  });

  it('consistently conceals missing, out-of-board, and unauthorized preflight resources', async () => {
    const source = await sharedSaveSource();
    const wrongBoard = randomUUID(), wrongStatus = randomUUID();
    await db('boards').insert({ tenant: customer, board_id: wrongBoard, board_name: 'Other board' });
    await db('statuses').insert({ tenant: customer, status_id: wrongStatus, name: 'Other status', status_type: 'ticket', item_type: 'ticket', board_id: wrongBoard, order_number: 1, is_closed: false });
    const denied = await source.closeRules.checkTicketClosure(ticketId, 'invalid');
    expect(denied).toMatchObject({ wouldClose: true, allowed: false, canOverride: false });
    expect(await source.closeRules.checkTicketClosure(ticketId, wrongStatus)).toEqual(denied);
    expect(await source.closeRules.checkTicketClosure(ticketId, randomUUID())).toEqual(denied);
    expect(await source.closeRules.checkTicketClosure(ticketId, openStatus, { assigned_to: tech.userId })).toEqual(denied);
    expect(await source.closeRules.checkTicketClosure(randomUUID(), progressStatus)).toEqual(denied);
    for (const target of [{ ...resource(), id: randomUUID() }, { ...resource(), relationshipId: randomUUID() }]) {
      expect(await (await sharedSaveSource(target, resource())).closeRules.checkTicketClosure(target.id, progressStatus)).toEqual(denied);
    }
  });

  it('T008 and T009 keep action redactions distinct and enforce their intersection for ticket edits', async () => {
    const tenant = msp;
    const bundleId = randomUUID(), revisionId = randomUUID();
    const relationship = db('co_management_relationships').where({ tenant: customer, relationship_id: relationshipId });
    const { sponsor_client_id } = await relationship.clone().first('sponsor_client_id');
    await db('authorization_bundles').insert({ tenant, bundle_id: bundleId, bundle_key: 'shared-edit-action-redactions',
      name: 'Shared edit action redactions', is_system: false, status: 'active' });
    await db('authorization_bundle_revisions').insert({ tenant, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published' });
    await db('authorization_bundles').where({ tenant, bundle_id: bundleId }).update({ published_revision_id: revisionId });
    await db('authorization_bundle_rules').insert([['read', 'url'], ['update', 'title']].map(([action, field], position) => ({
      tenant, bundle_id: bundleId, revision_id: revisionId, resource_type: 'ticket', action, position,
      template_key: 'selected_clients', constraint_key: 'hide_sensitive_fields', effect: 'narrow',
      config: JSON.stringify({ selectedClientIds: [sponsor_client_id], redactedFields: [field] }),
    })));
    const assignment = db('authorization_bundle_assignments').where({ tenant, bundle_id: bundleId });
    await db('authorization_bundle_assignments').insert({ tenant, bundle_id: bundleId, target_type: 'user', target_id: tech.userId, status: 'active' });
    await relationship.clone().update({ redacted_fields: ['description'] });
    try {
      for (const [action, fields] of [['read', ['url', 'description']], ['update', ['title', 'description']]] as const) {
        await withCoManagedSharedWork(db, tech, resource(), action, async context => {
          expect(context.redactedFields).toEqual(fields);
          expect(context.readRedactedFields).toEqual(['url', 'description']);
          expect(context.updateRedactedFields).toEqual(['title', 'description']);
        });
      }
      const editor = await getCoManagedTicketEditor(db, tech, resource());
      expect(editor.values.title).toBe('Printer down');
      expect(editor.values).not.toHaveProperty('url');
      expect(editor.editableFields).not.toContain('title');
      expect(editor.editableFields).toContain('due_date');

      holder.actor = tech;
      holder.user = { user_id: tech.userId, tenant: msp, user_type: 'internal', roles: [] };
      const { saveSharedTicketEditAction } = await import('@/lib/actions/coManagedTicketEditActions');
      const source = await sharedSaveSource();
      // The title was never editable on this screen, so the data source refuses it before any request.
      await expect(source.ticket.updateTicketWithCache(ticketId, { status_id: progressStatus, title: 'Forbidden title' }))
        .rejects.toMatchObject({ code: 'forbidden' });
      const denied = await saveSharedTicketEditAction(resource(), {
        operationId: randomUUID(), expected: { title: 'Printer down' }, patch: { title: 'Forbidden title' },
      });
      expect(denied).toEqual({ ok: false, code: 'sharingRestricted' });
      const due = '2027-01-01T00:00:00.000Z';
      expect(await saveSharedTicketEditAction(resource(), {
        operationId: randomUUID(), expected: { due_date: null }, patch: { due_date: due },
      })).toMatchObject({ ok: true });
      const row = await db('tickets').where({ tenant: customer, ticket_id: ticketId }).first('title', 'due_date');
      expect(row.title).toBe('Printer down');
      expect(new Date(row.due_date).toISOString()).toBe(due);
    } finally {
      await assignment.delete();
      await relationship.clone().update({ redacted_fields: [] });
    }
  });

  it.each(['update', 'read', 'relationship'])('makes category read-only and denies implicit subcategory clearing under a %s redaction', async policy => {
    const { board_id, client_id, priority_id } = await db('tickets').where({ tenant: customer, ticket_id: ticketId })
      .first('board_id', 'client_id', 'priority_id');
    const [id, category, subcategory, nextCategory, standardId, retainedCategory] = Array.from({ length: 6 }, () => randomUUID());
    const target = { ...resource(), id };
    await db('categories').insert([
      { category_id: category, category_name: 'Computers', standard_category_id: standardId, parent_category: null },
      { category_id: subcategory, category_name: 'Laptops', standard_category_id: null, parent_category: category },
      { category_id: nextCategory, category_name: 'Networks', standard_category_id: null, parent_category: null },
    ].map(row => ({ ...row, tenant: customer, board_id, created_by: admin.userId })));
    await db('itil_category_remap').insert({ tenant: customer, remap_id: randomUUID(), kind: 'identity',
      old_category_id: retainedCategory, standard_category_id: standardId });
    await db('tickets').insert({ tenant: customer, ticket_id: id, ticket_number: id, title: 'Shared classification',
      board_id, client_id, priority_id, status_id: openStatus, is_closed: false, entered_by: admin.userId,
      category_id: category, subcategory_id: subcategory });
    const relationship = db('co_management_relationships').where({ tenant: customer, relationship_id: relationshipId });
    const { sponsor_client_id } = await relationship.clone().first('sponsor_client_id');
    const tenant = msp, bundleId = randomUUID(), revisionId = randomUUID();
    const assignment = db('authorization_bundle_assignments').where({ tenant, bundle_id: bundleId });
    const subcategoryRedaction = ['tickets.subcategory_id'];
    if (policy === 'relationship') {
      await relationship.clone().update({ redacted_fields: subcategoryRedaction });
    } else {
      await db('authorization_bundles').insert({ tenant, bundle_id: bundleId, bundle_key: `subcategory-${policy}`,
        name: `Shared classification ${policy} redaction`, is_system: false, status: 'active' });
      await db('authorization_bundle_revisions').insert({ tenant, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published' });
      await db('authorization_bundles').where({ tenant, bundle_id: bundleId }).update({ published_revision_id: revisionId });
      await db('authorization_bundle_rules').insert({ tenant, bundle_id: bundleId, revision_id: revisionId,
        resource_type: 'ticket', action: policy, position: 0, template_key: 'selected_clients',
        constraint_key: 'hide_sensitive_fields', effect: 'narrow',
        config: JSON.stringify({ selectedClientIds: [sponsor_client_id], redactedFields: subcategoryRedaction }),
      });
      await db('authorization_bundle_assignments').insert({ tenant, bundle_id: bundleId, target_type: 'user', target_id: tech.userId, status: 'active' });
    }
    const clearPolicy = async () => {
      if (policy === 'relationship') await relationship.clone().update({ redacted_fields: [] });
      else await assignment.clone().delete();
    };

    try {
      const source = await sharedSaveSource(target);
      const { saveSharedTicketEditAction } = await import('@/lib/actions/coManagedTicketEditActions');
      const ticket = db('tickets').where({ tenant: customer, ticket_id: id });
      const before = await ticket.clone().first();
      await withCoManagedSharedWork(db, tech, target, 'update', async context => {
        expect(context.readRedactedFields).toEqual(policy === 'update' ? [] : subcategoryRedaction);
        expect(context.updateRedactedFields).toEqual(policy === 'read' ? [] : subcategoryRedaction);
      });
      const editor = await getCoManagedTicketEditor(db, tech, target);
      expect.soft(editor.editableFields).not.toContain('category_id');
      expect.soft(editor.sharingRestricted).toBe(true);
      expect.soft(source.screen.frozenFields).toContain('category_id');
      // The readable category stays on screen; nothing discloses the subcategory under it.
      expect(editor.values.category_id).toBe(category);
      expect(editor.selectedOptions.category_id).toEqual({ id: category, name: 'Computers' });
      expect(JSON.stringify(editor)).not.toContain(subcategory);
      expect(JSON.stringify(editor)).not.toContain('Laptops');

      const request = { operationId: randomUUID(), expected: { category_id: category, status_id: openStatus },
        patch: { category_id: nextCategory, status_id: closedStatus } };
      const preflight = await source.closeRules.checkTicketClosure(id, closedStatus, { category_id: nextCategory });
      expect.soft(preflight).toMatchObject({ wouldClose: true, allowed: false, canOverride: false, failures: [{ message: refusalMessage }] });
      // A frozen field is refused even when it would resolve to the current value.
      expect.soft(await source.closeRules.checkTicketClosure(id, closedStatus, { category_id: retainedCategory }))
        .toMatchObject({ wouldClose: true, allowed: false, canOverride: false });
      const refused = [request, ...[null, retainedCategory].map(category_id => (
        { operationId: randomUUID(), expected: { category_id: category }, patch: { category_id } }))];
      for (const attempt of refused) {
        expect.soft(await saveSharedTicketEditAction(target, attempt)).toEqual({ ok: false, code: 'sharingRestricted' });
        expect.soft(await ticket.clone().first()).toEqual(before);
        expect.soft(await db('co_management_command_receipts').where({ tenant: customer, operation_id: attempt.operationId }).first()).toBeUndefined();
      }

      expect(await source.ticket.updateTicketWithCache(id, { title: 'Retitled' })).toBe('success');
      expect(await ticket.clone().first('category_id', 'subcategory_id', 'title'))
        .toEqual({ category_id: category, subcategory_id: subcategory, title: 'Retitled' });

      await clearPolicy();
      const reloaded = await sharedSaveSource(target);
      const unrestricted = await getCoManagedTicketEditor(db, tech, target);
      expect(unrestricted.editableFields).toContain('category_id');
      expect(unrestricted).not.toHaveProperty('sharingRestricted');
      expect(reloaded.screen.frozenFields).not.toContain('category_id');
      // The retained standard ID resolves to the existing board copy, so there is no implicit clear.
      expect(await reloaded.closeRules.checkTicketClosure(id, closedStatus, { category_id: retainedCategory }))
        .toMatchObject({ wouldClose: true, allowed: true });
      expect(await saveSharedTicketEditAction(target, { operationId: randomUUID(),
        expected: { category_id: category }, patch: { category_id: retainedCategory },
      })).toMatchObject({ ok: true });
      expect(await ticket.clone().first('category_id', 'subcategory_id'))
        .toEqual({ category_id: category, subcategory_id: subcategory });
      expect(await reloaded.closeRules.checkTicketClosure(id, closedStatus, { category_id: nextCategory }))
        .toMatchObject({ wouldClose: true, allowed: true });
      expect(await reloaded.ticket.updateTicketWithCache(id, { category_id: nextCategory, status_id: closedStatus })).toBe('success');
      expect(await ticket.clone().first('category_id', 'subcategory_id', 'status_id'))
        .toEqual({ category_id: nextCategory, subcategory_id: null, status_id: closedStatus });
    } finally {
      await clearPolicy();
    }
  });

  /** Two otherwise identical tickets, one with a subcategory and one without. */
  async function classifiedTickets() {
    const { board_id, client_id, priority_id } = await db('tickets').where({ tenant: customer, ticket_id: ticketId })
      .first('board_id', 'client_id', 'priority_id');
    const [category, subcategory, nextCategory] = Array.from({ length: 3 }, () => randomUUID());
    await db('categories').insert([
      { category_id: category, category_name: `Devices ${category}`, parent_category: null },
      { category_id: subcategory, category_name: `Docks ${subcategory}`, parent_category: category },
      { category_id: nextCategory, category_name: `Access ${nextCategory}`, parent_category: null },
    ].map(row => ({ ...row, tenant: customer, board_id, created_by: admin.userId })));
    const insert = async (subcategory_id: string | null) => {
      const id = randomUUID();
      await db('tickets').insert({ tenant: customer, ticket_id: id, ticket_number: id, title: 'Classified', board_id, client_id,
        priority_id, status_id: openStatus, is_closed: false, entered_by: admin.userId, category_id: category, subcategory_id });
      return { ...resource(), id };
    };
    return { category, nextCategory, targets: [await insert(subcategory), await insert(null)] };
  }

  it('says sharing settings refused a save when the limits tighten while the ticket is open, whatever the ticket holds', async () => {
    const { category, nextCategory, targets } = await classifiedTickets();
    const relationship = db('co_management_relationships').where({ tenant: customer, relationship_id: relationshipId });
    const opened = [];
    for (const target of targets) {
      expect(await getCoManagedTicketEditor(db, tech, target)).not.toHaveProperty('sharingRestricted');
      opened.push({ target, source: await sharedSaveSource(target) });
    }
    await relationship.clone().update({ redacted_fields: ['tickets.subcategory_id'] });
    try {
      const outcomes = [];
      for (const { target, source } of opened) {
        outcomes.push({
          flag: (await getCoManagedTicketEditor(db, tech, target)).sharingRestricted,
          preflight: await source.closeRules.checkTicketClosure(target.id, closedStatus, { category_id: nextCategory }),
          save: await source.ticket.updateTicketWithCache(target.id, { category_id: nextCategory }),
        });
        expect(await db('tickets').where({ tenant: customer, ticket_id: target.id }).first('category_id')).toEqual({ category_id: category });
      }
      expect(outcomes[0]).toEqual({
        flag: true,
        preflight: { wouldClose: true, allowed: false, canOverride: false, failures: [{ rule: 'required_fields', message: refusalMessage }] },
        save: refused,
      });
      expect(outcomes[1]).toEqual(outcomes[0]);
    } finally {
      await relationship.clone().update({ redacted_fields: [] });
    }
  });

  it('keeps refusals that sharing settings did not cause generic and adds no note for them', async () => {
    const { nextCategory, targets: [target, master] } = await classifiedTickets();
    const { category_id } = await db('tickets').where({ tenant: customer, ticket_id: target.id }).first('category_id');
    const { saveSharedTicketEditAction } = await import('@/lib/actions/coManagedTicketEditActions');
    const attempt = (patch: Record<string, string>, expected: Record<string, string>) => saveSharedTicketEditAction(target,
      { operationId: randomUUID(), expected, patch });
    await sharedSaveSource(target);
    // A bundled child ticket freezes status through workflow, not through sharing.
    await db('tickets').where({ tenant: customer, ticket_id: target.id }).update({ master_ticket_id: master.id });
    expect(await getCoManagedTicketEditor(db, tech, target)).not.toHaveProperty('sharingRestricted');
    expect(await attempt({ status_id: progressStatus }, { status_id: openStatus })).toEqual({ ok: false, code: 'forbidden' });

    // Read-only access: the limits would lock the category too, but they are not why this user cannot edit.
    const relationship = db('co_management_relationships').where({ tenant: customer, relationship_id: relationshipId });
    const scope = db('co_management_board_scopes').where({ tenant: customer, relationship_id: relationshipId });
    await relationship.clone().update({ redacted_fields: ['tickets.subcategory_id'] });
    await scope.clone().update({ can_collaborate: false });
    try {
      const editor = await getCoManagedTicketEditor(db, tech, target);
      expect(editor.editableFields).toEqual([]);
      expect(editor).not.toHaveProperty('sharingRestricted');
      expect(await attempt({ category_id: nextCategory }, { category_id })).toEqual({ ok: false, code: 'forbidden' });
    } finally {
      await scope.clone().update({ can_collaborate: true });
      await relationship.clone().update({ redacted_fields: [] });
    }
  });

  it('T014 rechecks a revocation in flight before replacing SLA priority mappings', async () => {
    const target = { customerTenant: customer, relationshipId };
    const manager = await actorFor(msp, [['co_management', 'manage'], ['client', 'read'], ['ticket', 'read']]);
    const mspPriorities = [randomUUID(), randomUUID()];
    await db('priorities').insert(mspPriorities.map((id, index) => ({
      tenant: msp, priority_id: id, priority_name: `Mapping priority ${index}`, item_type: 'ticket', order_number: index + 1,
    })));
    const { priority_id: customerPriorityId } = await db('tickets').where({ tenant: customer, ticket_id: ticketId }).first('priority_id');
    const mappings = db('co_managed_sla_priority_mappings').where({ tenant: msp, customer_tenant: customer, relationship_id: relationshipId });
    await replaceCoManagedSlaPriorityMappings(db, manager, target, [{ customerPriorityId, mspPriorityId: mspPriorities[0] }]);
    await replaceCoManagedSlaPriorityMappings(db, manager, target, [{ customerPriorityId, mspPriorityId: mspPriorities[1] }]);
    expect(await mappings.clone().pluck('msp_priority_id')).toEqual([mspPriorities[1]]);
    await expect(replaceCoManagedSlaPriorityMappings(db, admin, target, [])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(replaceCoManagedSlaPriorityMappings(db, tech, target, [])).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const revocation = await db.transaction();
    const { pid } = (await revocation.raw('SELECT pg_backend_pid() AS pid')).rows[0];
    await revocation('user_roles').where({ tenant: msp, user_id: manager.userId }).delete();
    let settled = false;
    const save = replaceCoManagedSlaPriorityMappings(db, manager, target, []).then(
      () => { settled = true; return null; },
      error => { settled = true; return error; },
    );
    let blocked = false;
    try {
      for (let attempt = 0; !settled && attempt < 100; attempt++) {
        const { rows } = await db.raw('SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))', [pid]);
        if (rows.length) { blocked = true; break; }
        await delay(20);
      }
    } finally {
      await revocation.commit();
    }
    const result = await save;
    expect(blocked).toBe(true);
    expect(result).toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await mappings.clone().pluck('msp_priority_id')).toEqual([mspPriorities[1]]);
  });

  it('after hand-back responsibility returns to the customer', async () => {
    const current = await screen(tech);
    expect(current.summary.fields.work_revision).toBe(1);
    await handBackCoManagedTicket(db, tech, resource(), handoff(1));
    const s = await screen(admin);
    expect(s.summary.fields).toMatchObject({ responsibility: 'customer', work_revision: 2 });
    expect(s.canEscalate).toBe(true);
    expect(s.canHandBack).toBe(false);
  });
});
