import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import pg from 'pg';
import { createTenant, createClient, createUser } from '../../../test-utils/testDataFactory';
import { createCoManagedDeliveryProvider } from '../../../../packages/co-managed/src/deliveryProvider';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { CO_MANAGED_LEDGER, claimDelivery, finishDelivery } from '@shared/lib/deliveryLedger';
import { coManagedDeliverySeam, coManagedInboundCommentSeam, coManagedInboundOperationId, type RoutingDelivery, type CoManagedDeliveryProvider } from '@shared/lib/coManagedDelivery';

const h = vi.hoisted(() => ({ conn: null as any, sent: [] as string[], emailParams: [] as any[], inAppParams: [] as any[], projectionUnavailable: false, crashAfterClaim: false }));
vi.mock('../../lib/db/db', () => ({ getConnection: async () => h.conn }));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  withAdminTransaction: async (work: (trx: Knex.Transaction) => Promise<unknown>) => h.conn.transaction(work),
}));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', async importOriginal => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/ticketRecordAuthorization')>();
  return { ...actual, authorizeTicketRecordAccessDecision: async (...args: Parameters<typeof actual.authorizeTicketRecordAccessDecision>) => {
    const access = await actual.authorizeTicketRecordAccessDecision(...args);
    return h.projectionUnavailable ? { ...access, decision: { ...access.decision, redactedFields: undefined } } : access;
  } };
});
const sponsorAuthorization = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/co-managed/sharedWorkIdentity', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/co-managed/sharedWorkIdentity')>()),
  authorizeCoManagedWorkRecord: sponsorAuthorization,
}));

// Provider boundary stubs. Both honour the real ledger protocol (claimDelivery / finishDelivery) exactly as the
// production senders do, so the assertions exercise the real co_management_deliveries table.
vi.mock('../../lib/notifications/sendEventEmail', () => ({
  sendEventEmail: async (o: any) => {
    h.emailParams.push(o);
    const { claimDelivery, finishDelivery } = await import('@shared/lib/deliveryLedger');
    const t = o.delivery.ledgerTenant;
    if (!(await claimDelivery(h.conn, o.delivery.ledger, t, o.delivery.key, o.delivery.extra))) return;
    if (h.crashAfterClaim) throw new Error('worker died between claim and finish');
    h.sent.push(`email:${o.to}`);
    await finishDelivery(h.conn, o.delivery.ledger, t, o.delivery.key, 'sent');
  },
}));
vi.mock('@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions', () => ({
  createNotificationFromTemplateInternal: async (_c: any, req: any, o: any) => {
    h.inAppParams.push(req);
    const { claimDelivery, finishDelivery } = await import('@shared/lib/deliveryLedger');
    await h.conn.transaction(async (trx: Knex.Transaction) => {
      if (!(await claimDelivery(trx, o.delivery.ledger, o.delivery.ledgerTenant, o.delivery.key, o.delivery.extra))) return;
      h.sent.push(`in_app:${req.user_id}`);
      await finishDelivery(trx, o.delivery.ledger, o.delivery.ledgerTenant, o.delivery.key, 'sent');
    });
  },
}));

import { recoverRoutingForTenant, coManagedRoutingTenants } from '../../lib/co-managed/routingRecovery';
import { deliverRouting, deliverRoutingRow } from '../../lib/notifications/coManagedRoutingDelivery';

describe('co-managed delivery: exactly once, query cost, kill switch (migrated PostgreSQL)', () => {
  let conn: Knex;
  const tenant = randomUUID();
  const ledger = (kind: string, source: string, recipient: string) => ({ delivery_kind: kind, source_id: source, recipient });
  const rowsOf = (source: string) => conn('co_management_deliveries').where({ tenant, source_id: source }).orderBy('recipient');

  const route = (source: string, kind: 'routing_in_app' | 'routing_email', who: string): RoutingDelivery => ({
    tenant, deliveryKind: kind, sourceId: source, event: 'escalation_received',
    recipient: { kind: 'msp_user', principalId: who, email: kind === 'routing_email' ? `${who}@example.test` : undefined, redactedFields: [] },
    recipientTenant: tenant, ticketId: randomUUID(), ticketNumber: 'T-1', ticketTitle: 'Printer', actorName: 'Ann', actorOrganization: 'Acme', allowed: true,
  });
  /** A provider whose pendingRouting reads the REAL ledger rows (pending/failed only), like the production provider. */
  const provider = (rows: Map<string, RoutingDelivery>): CoManagedDeliveryProvider => ({
    pendingRouting: async (t, o) => {
      const waiting = await conn('co_management_deliveries').where({ tenant: t }).whereIn('state', ['pending', 'failed'])
        .modify(q => { if (o?.sourceId) q.where('source_id', o.sourceId); });
      return waiting.map(r => rows.get(`${r.delivery_kind}|${r.source_id}|${r.recipient}`)!).filter(Boolean);
    },
    flagStaleRoutingSending: async (t, ms) => conn('co_management_deliveries').where({ tenant: t, state: 'sending' })
      .whereIn('delivery_kind', ['routing_in_app', 'routing_email']).where('updated_at', '<', new Date(Date.now() - ms)).update({ requires_reconciliation: true }),
  } as unknown as CoManagedDeliveryProvider);
  async function seedPending(rows: RoutingDelivery[]) {
    const map = new Map<string, RoutingDelivery>();
    for (const r of rows) {
      const recipient = r.recipient.email ?? r.recipient.principalId;
      await conn('co_management_deliveries').insert({ tenant, delivery_kind: r.deliveryKind, source_id: r.sourceId, recipient, recipient_kind: 'msp_user', state: 'pending', attempts: 0 });
      map.set(`${r.deliveryKind}|${r.sourceId}|${recipient}`, r);
    }
    return map;
  }

  beforeAll(async () => { conn = await createTestDbConnection(); h.conn = conn; });
  afterAll(async () => { await conn?.destroy(); });
  beforeEach(() => { h.sent.length = 0; h.emailParams.length = 0; h.inAppParams.length = 0; h.projectionUnavailable = false; h.crashAfterClaim = false; delete process.env.FORCE_CAPABILITIES; coManagedDeliverySeam.reset(); });
  afterEach(async () => { await conn('co_management_deliveries').where({ tenant }).delete(); process.env.FORCE_CAPABILITIES = ''; coManagedDeliverySeam.reset(); });

  describe('exactly once per audience, in-app and email', () => {
    it.each(['comment_in_app', 'comment_email'])('%s: a replayed TICKET_COMMENT_ADDED claims each recipient once', async kind => {
      const source = randomUUID();
      const wins: boolean[] = [];
      for (let replay = 0; replay < 3; replay++) {
        for (const who of ['a@example.test', 'b@example.test']) {
          if (await claimDelivery(conn, CO_MANAGED_LEDGER, tenant, ledger(kind, source, who), { recipient_kind: 'msp_user' })) {
            wins.push(true); await finishDelivery(conn, CO_MANAGED_LEDGER, tenant, ledger(kind, source, who), 'sent');
          }
        }
      }
      expect(wins).toHaveLength(2);
      expect((await rowsOf(source)).map(r => r.state)).toEqual(['sent', 'sent']);
    });

    it('concurrent claims for one recipient: exactly one owner', async () => {
      const source = randomUUID();
      const results = await Promise.all(Array.from({ length: 8 }, () => claimDelivery(conn, CO_MANAGED_LEDGER, tenant, ledger('comment_email', source, 'x@example.test'), { recipient_kind: 'customer_user' })));
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('a retried routing event (in-app and email) delivers each owed row once', async () => {
      const source = randomUUID();
      const rows = [route(source, 'routing_in_app', 'u1'), route(source, 'routing_email', 'u1')];
      const p = provider(await seedPending(rows));
      process.env.FORCE_CAPABILITIES = 'co-managed:on';
      await deliverRouting(p, tenant, { sourceId: source });
      await deliverRouting(p, tenant, { sourceId: source }); // the retried event
      await deliverRouting(p, tenant, {});                   // recovery sweeping the same rows
      expect(h.sent.sort()).toEqual(['email:u1@example.test', 'in_app:u1']);
      expect((await rowsOf(source)).map(r => r.state)).toEqual(['sent', 'sent']);
      // A pending row claimed once and sent is one real attempt (it was written with attempts = 0).
      expect((await rowsOf(source)).map(r => r.attempts)).toEqual([1, 1]);
    });

    it('a crash between claim and finish leaves the row sending: never re-sent, flagged for reconciliation', async () => {
      const source = randomUUID();
      const p = provider(await seedPending([route(source, 'routing_email', 'u2')]));
      process.env.FORCE_CAPABILITIES = 'co-managed:on';
      h.crashAfterClaim = true;
      expect((await deliverRouting(p, tenant, { sourceId: source })).failed).toBe(1);
      h.crashAfterClaim = false;
      await deliverRouting(p, tenant, {}); await deliverRouting(p, tenant, { sourceId: source });
      expect(h.sent).toEqual([]);
      const [row] = await rowsOf(source);
      expect(row.state).toBe('sending');
      await conn('co_management_deliveries').where({ tenant, source_id: source }).update({ updated_at: new Date(Date.now() - 3_600_000) });
      expect(await p.flagStaleRoutingSending(tenant, 15 * 60_000)).toBe(1);
      expect((await rowsOf(source))[0]).toMatchObject({ state: 'sending', requires_reconciliation: true });
      await deliverRouting(p, tenant, {});
      expect(h.sent).toEqual([]);
    });

    it('a failed row is retried once; a duplicate delivery key cannot be inserted twice', async () => {
      const source = randomUUID(), key = ledger('routing_email', source, 'f@example.test'), extra = { recipient_kind: 'msp_user' };
      expect(await claimDelivery(conn, CO_MANAGED_LEDGER, tenant, key, extra)).toBe(true);
      await finishDelivery(conn, CO_MANAGED_LEDGER, tenant, key, 'failed', { error: 'smtp 451' });
      expect(await claimDelivery(conn, CO_MANAGED_LEDGER, tenant, key, extra)).toBe(true);
      expect(await claimDelivery(conn, CO_MANAGED_LEDGER, tenant, key, extra)).toBe(false);
      await finishDelivery(conn, CO_MANAGED_LEDGER, tenant, key, 'sent');
      expect((await rowsOf(source))[0]).toMatchObject({ state: 'sent', attempts: 2 });
      await expect(conn('co_management_deliveries').insert({ tenant, ...key, recipient_kind: 'msp_user' })).rejects.toMatchObject({ code: '23505' });
    });
  });

  it('a duplicate inbound message maps to the same operation id (the writer receipt then replays, never re-creates)', () => {
    const t = randomUUID(), ticket = randomUUID();
    expect(coManagedInboundOperationId(t, ticket, '<m1@x>')).toBe(coManagedInboundOperationId(t, ticket, '<m1@x>'));
    expect(coManagedInboundOperationId(t, ticket, '<m1@x>')).not.toBe(coManagedInboundOperationId(t, ticket, '<m2@x>'));
  });

  it('T010 requires an evaluated sponsor projection before delivering either channel', async () => {
    const customer = await createTenant(conn, 'Routing projection customer', { productCode: 'co_managed' });
    const sponsor = await createTenant(conn, 'Routing projection sponsor', { productCode: 'psa' });
    const client = await createClient(conn, customer, 'Routing projection client');
    const sponsorClient = await createClient(conn, sponsor, 'Routing projection sponsor client');
    const email = 'routing-sponsor@example.test';
    const tech = await createUser(conn, sponsor, { email, user_type: 'internal' });
    const customerUser = await createUser(conn, customer, { user_type: 'internal' });
    const relationshipId = randomUUID(), ticketId = randomUUID(), board = randomUUID(), status = randomUUID(), priority = randomUUID();
    await conn('boards').insert({ tenant: customer, board_id: board, board_name: 'Support' });
    await conn('statuses').insert({ tenant: customer, status_id: status, board_id: board, name: 'Open',
      status_type: 'ticket', item_type: 'ticket', order_number: 1, is_closed: false });
    await conn('priorities').insert({ tenant: customer, priority_id: priority, priority_name: 'Normal', order_number: 1, item_type: 'ticket' });
    await conn('co_management_relationships').insert({
      tenant: customer, relationship_id: relationshipId, sponsor_tenant: sponsor, sponsor_client_id: sponsorClient,
      state: 'active', visibility_mode: 'board_scope', accepted_by: customerUser, accepted_at: new Date(), redacted_fields: [],
    });
    await conn('co_management_board_scopes').insert({
      tenant: customer, relationship_id: relationshipId, board_id: board, can_collaborate: true,
    });
    await conn('co_management_staff_assignments').insert({
      tenant: sponsor, customer_tenant: customer, relationship_id: relationshipId,
      principal_type: 'user', principal_id: tech, relationship_role: 'technician',
    });
    const values = { title: 'Protected sponsor title', number: 'SP-215', actor: 'Protected actor', organization: 'Protected organization' };
    await conn('tickets').insert({
      tenant: customer, ticket_id: ticketId, ticket_number: values.number, title: values.title,
      client_id: client, board_id: board, status_id: status, priority_id: priority, entered_by: customerUser,
    });

    const provider = createCoManagedDeliveryProvider();
    const deliver = async () => {
      const sourceId = randomUUID();
      const payload = { event: 'escalation_received', ticketId, relationshipId, sponsorTenant: sponsor,
        principalId: tech, actorName: values.actor, actorOrganization: values.organization };
      await conn('co_management_deliveries').insert([['routing_email', email], ['routing_in_app', tech]].map(([kind, recipient]) => ({
        tenant: customer, delivery_kind: kind, source_id: sourceId, recipient, recipient_kind: 'msp_user', payload, state: 'pending', attempts: 0,
      })));
      const tally = await deliverRouting(provider, customer, { sourceId });
      const ledgerRows = await conn('co_management_deliveries').where({ tenant: customer, source_id: sourceId }).select('state', 'error_code');
      return { tally, ledgerRows };
    };

    sponsorAuthorization.mockResolvedValue({ allowed: true, redactedFields: [] });
    expect((await deliver()).tally).toEqual({ sent: 2, skipped: 0, failed: 0 });
    expect(sponsorAuthorization).toHaveBeenCalledWith(expect.anything(), { kind: 'notification_recipient', tenant: sponsor, userId: tech },
      expect.anything(), 'ticket', 'read', expect.anything());
    for (const payload of [h.emailParams.at(-1), h.inAppParams.at(-1)]) {
      for (const value of Object.values(values)) expect(JSON.stringify(payload)).toContain(value);
    }

    sponsorAuthorization.mockResolvedValue({ allowed: true, redactedFields: ['tickets.title', 'ticket_number', 'actor'] });
    await conn('co_management_relationships').where({ tenant: customer, relationship_id: relationshipId })
      .update({ redacted_fields: ['client_name'] });
    expect((await deliver()).tally).toEqual({ sent: 2, skipped: 0, failed: 0 });
    for (const payload of [h.emailParams.at(-1), h.inAppParams.at(-1)]) {
      for (const value of Object.values(values)) expect(JSON.stringify(payload)).not.toContain(value);
    }

    sponsorAuthorization.mockResolvedValue({ allowed: true });
    await conn('co_management_relationships').where({ tenant: customer, relationship_id: relationshipId }).update({ redacted_fields: [] });
    expect(await deliver()).toEqual({
      tally: { sent: 0, skipped: 2, failed: 0 },
      ledgerRows: Array(2).fill({ state: 'sent', error_code: 'recipient_not_permitted' }),
    });
    expect(h.emailParams).toHaveLength(2);
    expect(h.inAppParams).toHaveLength(2);
    expect(h.sent).toHaveLength(4);
  });

  describe('customer recipient re-authorization at delivery (alga-2026-0003007) — ledger key vs current email', () => {
    const customerRow = (source: string, kind: 'routing_in_app' | 'routing_email', over: Partial<RoutingDelivery>): RoutingDelivery => ({
      tenant, deliveryKind: kind, sourceId: source, event: 'escalation_returned',
      recipient: { kind: 'customer_user', principalId: 'cu1', email: kind === 'routing_email' ? 'new@example.test' : undefined, redactedFields: [] },
      ledgerRecipient: kind === 'routing_email' ? 'old@example.test' : 'cu1',
      recipientTenant: tenant, ticketId: randomUUID(), ticketNumber: 'T-9', ticketTitle: 'Secret', actorName: 'Ann', actorOrganization: 'MSP', allowed: true, ...over,
    });
    const seedStored = async (source: string, recipientKind = 'customer_user') => {
      for (const [delivery_kind, recipient] of [['routing_in_app', 'cu1'], ['routing_email', 'old@example.test']])
        await conn('co_management_deliveries').insert({ tenant, delivery_kind, source_id: source, recipient, recipient_kind: recipientKind, state: 'pending', attempts: 0 });
    };

    it('T010 projects hand-back email and in-app payloads using the current customer ticket policy', async () => {
      const customer = await createTenant(conn, 'Handback customer');
      const clientId = await createClient(conn, customer, 'Handback client');
      const email = 'assignee@example.test';
      const user = await createUser(conn, customer, { email, user_type: 'internal' });
      const ticketId = randomUUID(), boardId = randomUUID(), statusId = randomUUID(), priorityId = randomUUID();
      const roleId = randomUUID(), permissionId = randomUUID();
      await conn('roles').insert({ tenant: customer, role_id: roleId, role_name: 'Handback reader', client: false, msp: true });
      await conn('permissions').insert({ tenant: customer, permission_id: permissionId, resource: 'ticket', action: 'read', msp: true, client: false });
      await conn('role_permissions').insert({ tenant: customer, role_id: roleId, permission_id: permissionId });
      await conn('user_roles').insert({ tenant: customer, user_id: user, role_id: roleId });
      await conn('boards').insert({ tenant: customer, board_id: boardId, board_name: 'Support' });
      await conn('statuses').insert({ tenant: customer, status_id: statusId, board_id: boardId, name: 'Open',
        status_type: 'ticket', item_type: 'ticket', order_number: 1, is_closed: false });
      await conn('priorities').insert({ tenant: customer, priority_id: priorityId, priority_name: 'Normal', order_number: 1, item_type: 'ticket' });
      const values = { title: 'Private handback subject', number: 'HB-123', actor: 'Private actor', organization: 'Private organization' };
      await conn('tickets').insert({ tenant: customer, ticket_id: ticketId, ticket_number: values.number, title: values.title,
        client_id: clientId, board_id: boardId, status_id: statusId, priority_id: priorityId, assigned_to: user, entered_by: user });
      const provider = createCoManagedDeliveryProvider();
      const enqueue = async () => {
        const sourceId = randomUUID();
        const payload = { event: 'escalation_returned', ticketId, principalId: user, actorName: values.actor, actorOrganization: values.organization };
        await conn('co_management_deliveries').insert([['routing_email', email], ['routing_in_app', user]].map(([kind, recipient]) => ({
          tenant: customer, delivery_kind: kind, source_id: sourceId, recipient, recipient_kind: 'customer_user', payload, state: 'pending', attempts: 0,
        })));
        return sourceId;
      };
      const run = (sourceId: string) => deliverRouting(provider, customer, { sourceId });
      const expectPayload = (payload: unknown, visible: boolean) => {
        const serialized = JSON.stringify(payload);
        for (const value of Object.values(values)) {
          if (visible) expect(serialized).toContain(value);
          else expect(serialized).not.toContain(value);
        }
      };

      expect(await run(await enqueue())).toMatchObject({ sent: 2 });
      expectPayload(h.emailParams.at(-1), true);
      expectPayload(h.inAppParams.at(-1), true);

      const bundleId = randomUUID(), revisionId = randomUUID();
      const redactedFields = ['tickets.title', 'ticket_number', 'actor', 'client_name', 'ticket_id'];
      await conn('authorization_bundles').insert({ tenant: customer, bundle_id: bundleId, bundle_key: 'handback-reader', name: 'Handback reader',
        is_system: false, status: 'active' });
      await conn('authorization_bundle_revisions').insert({ tenant: customer, revision_id: revisionId, bundle_id: bundleId,
        revision_number: 1, lifecycle_state: 'published' });
      await conn('authorization_bundles').where({ tenant: customer, bundle_id: bundleId }).update({ published_revision_id: revisionId });
      await conn('authorization_bundle_rules').insert({ tenant: customer, bundle_id: bundleId, revision_id: revisionId,
        resource_type: 'ticket', action: 'read', template_key: 'selected_clients', constraint_key: 'hide_sensitive_fields', effect: 'narrow',
        config: JSON.stringify({ selectedClientIds: [clientId], redactedFields }), position: 0 });
      await conn('authorization_bundle_assignments').insert({ tenant: customer, bundle_id: bundleId, target_type: 'user', target_id: user, status: 'active' });

      const masked = await enqueue();
      const rows = await provider.pendingRouting(customer, { sourceId: masked });
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).toMatchObject({ allowed: true, recipient: { redactedFields: expect.arrayContaining(redactedFields) } });
      expect(await run(masked)).toMatchObject({ sent: 2 });
      expectPayload(h.emailParams.at(-1), false);
      expectPayload(h.inAppParams.at(-1), false);
      expect(h.emailParams.at(-1).context.ticket.url).toBe('');
      expect(h.inAppParams.at(-1).link).toBeUndefined();
      expect(h.inAppParams.at(-1).data).toEqual({ actorName: 'A team member', actorOrganization: '', ticketTitle: 'Shared ticket', ticketNumber: 'Shared ticket' });

      const unavailable = await enqueue();
      h.projectionUnavailable = true;
      expect(await run(unavailable)).toMatchObject({ sent: 0, skipped: 2 });
      expect(h.emailParams).toHaveLength(2);
      expect(h.inAppParams).toHaveLength(2);
      const stored = await conn('co_management_deliveries').where({ tenant: customer, source_id: unavailable }).select('state', 'error_code');
      expect(stored).toEqual(Array(2).fill({ state: 'sent', error_code: 'recipient_not_permitted' }));
    });

    it('email goes to the CURRENT address and the ORIGINAL ledger row ends sent (not orphaned, not redelivered)', async () => {
      const source = randomUUID(); await seedStored(source);
      expect(await deliverRoutingRow(customerRow(source, 'routing_email', {}))).toBe('sent');
      expect(await deliverRoutingRow(customerRow(source, 'routing_email', {}))).toBe('sent'); // replay: claim loses, no second send
      expect(h.sent).toEqual(['email:new@example.test']);
      const rows = await rowsOf(source);
      expect(rows.map(r => r.recipient)).toEqual(['cu1', 'old@example.test']);
      expect(rows.find(r => r.delivery_kind === 'routing_email')).toMatchObject({ state: 'sent', attempts: 1 });
    });

    it('recovered sponsor email goes to the changed current address and closes the captured outbox row', async () => {
      const source = randomUUID(); await seedStored(source, 'msp_user');
      const row = customerRow(source, 'routing_email', {
        recipient: { kind: 'msp_user', principalId: 'msp1', email: 'current@example.test', redactedFields: [] },
        ledgerRecipient: 'old@example.test', recipientTenant: tenant,
      });
      expect(await deliverRoutingRow(row)).toBe('sent');
      expect(await deliverRoutingRow(row)).toBe('sent');
      expect(h.sent).toEqual(['email:current@example.test']);
      expect(h.emailParams[0]).toMatchObject({ coManagedRouting: true,
        delivery: { key: { recipient: 'old@example.test' }, ledgerTenant: tenant } });
      const [stored] = await rowsOf(source).where({ delivery_kind: 'routing_email' });
      expect(stored).toMatchObject({ recipient: 'old@example.test', state: 'sent', attempts: 1 });
    });

    it('disallowed rows finish as sent/recipient_not_permitted against the stored key; nothing is sent; in-app and email are independent', async () => {
      const source = randomUUID(); await seedStored(source);
      expect(await deliverRoutingRow(customerRow(source, 'routing_email', { allowed: false }))).toBe('skipped');
      expect(h.sent).toEqual([]);
      const byKind = Object.fromEntries((await rowsOf(source)).map(r => [r.delivery_kind, r]));
      expect(byKind.routing_email).toMatchObject({ state: 'sent', error_code: 'recipient_not_permitted' });
      expect(byKind.routing_in_app.state).toBe('pending'); // the other row's outcome is untouched
      expect(await deliverRoutingRow(customerRow(source, 'routing_in_app', {}))).toBe('sent');
      expect(h.sent).toEqual(['in_app:cu1']);
    });
  });

  describe('kill switch: FORCE_CAPABILITIES=co-managed:off', () => {
    it('tenants() issues no query against co_management_deliveries while forced off', async () => {
      const queried: string[] = [];
      const fakeDb = { unscoped: (table: string) => { queried.push(table); throw new Error('unexpected scan'); } } as any;
      for (const forced of ['co-managed:off', 'co-managed:bogus']) {
        process.env.FORCE_CAPABILITIES = forced;
        expect(await coManagedRoutingTenants(fakeDb)).toEqual([]);
      }
      expect(queried).toEqual([]);
      process.env.FORCE_CAPABILITIES = 'co-managed:on';
      await expect(coManagedRoutingTenants(fakeDb)).rejects.toThrow('unexpected scan'); // control: the scan does happen otherwise
      expect(queried).toEqual(['co_management_deliveries']);
    });

    it('rows wait while forced off, then drain exactly once when lifted', async () => {
      const source = randomUUID();
      const p = provider(await seedPending([route(source, 'routing_in_app', 'k1'), route(source, 'routing_email', 'k1')]));
      coManagedDeliverySeam.register(() => p);
      process.env.FORCE_CAPABILITIES = 'co-managed:off';
      const { invalidateCapability } = await import('@alga-psa/core/capability');
      invalidateCapability('co-managed');
      expect(await recoverRoutingForTenant(tenant)).toMatchObject({ sent: 0 });
      expect(h.sent).toEqual([]);
      expect((await rowsOf(source)).map(r => r.state)).toEqual(['pending', 'pending']);

      process.env.FORCE_CAPABILITIES = 'co-managed:on';
      invalidateCapability('co-managed');
      expect(await recoverRoutingForTenant(tenant)).toMatchObject({ sent: 2 });
      await recoverRoutingForTenant(tenant);
      expect(h.sent.sort()).toEqual(['email:k1@example.test', 'in_app:k1']);
      expect((await rowsOf(source)).map(r => r.state)).toEqual(['sent', 'sent']);
    });
  });

  describe('query cost for a plain PSA tenant', () => {
    function countStatements() {
      const original = pg.Client.prototype.query;
      const seen: string[] = [];
      (pg.Client.prototype as any).query = function (this: unknown, ...args: any[]) {
        const first = args[0]; seen.push(typeof first === 'string' ? first : first?.text ?? '<unknown>');
        return (original as any).apply(this, args);
      };
      return { seen, stop: () => { (pg.Client.prototype as any).query = original; } };
    }
    it('control: the counter observes statements', async () => {
      const c = countStatements();
      try { await conn.raw('select 1'); } finally { c.stop(); }
      expect(c.seen.length).toBeGreaterThan(0);
    });
    it('no provider registered (flag off / package absent): 0 statements for the delivery, inbound and workflow seams', async () => {
      const c = countStatements();
      try {
        expect(await coManagedDeliverySeam.resolve(tenant)).toBeNull();
        expect(await coManagedInboundCommentSeam.resolve(tenant)).toBeNull();
      } finally { c.stop(); }
      expect(c.seen).toEqual([]);
    });
    it('provider registered but tenant not served (forced off): 0 statements, and no co_management_* SQL', async () => {
      coManagedDeliverySeam.register(() => { throw new Error('provider must not be constructed for a non-served tenant'); });
      process.env.FORCE_CAPABILITIES = 'co-managed:off';
      const { invalidateCapability } = await import('@alga-psa/core/capability');
      invalidateCapability('co-managed');
      const c = countStatements();
      try {
        for (let i = 0; i < 5; i++) expect(await coManagedDeliverySeam.resolve(tenant)).toBeNull(); // 5 comment adds / inbound messages
        expect(await recoverRoutingForTenant(tenant)).toMatchObject({ sent: 0 });
      } finally { c.stop(); }
      expect(c.seen.filter(s => /co_management_/.test(s))).toEqual([]);
      expect(c.seen).toEqual([]);
    });
  });
});
