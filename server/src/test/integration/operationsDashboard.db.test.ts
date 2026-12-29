import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { readMetrics } from '@/lib/operationsDashboard/metrics';
import { makeWidget, overview } from '@/lib/operationsDashboard/model';
import { deleteView, listViews, saveView } from '@/lib/operationsDashboard/views';

const permissions = vi.hoisted(() => new Set(['ticket', 'billing', 'time_entry', 'opportunities']));
vi.mock('@alga-psa/auth/rbac', () => ({
  checkMultiplePermissions: async (_user: unknown, checks: Array<{ resource: string }>) =>
    checks.map(check => ({ ...check, granted: permissions.has(check.resource) })),
}));

const tenant = randomUUID();
const other = randomUUID();
const viewer = { tenant, user_id: randomUUID(), user_type: 'internal' } as IUserWithRoles;
const teammate = randomUUID();
const now = new Date('2026-11-08T12:00:00Z');
let db: Knex;

describe('operations dashboard', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false, runSeeds: false });
  });
  afterAll(async () => { await db?.destroy(); });

  it('shares only within the tenant, and only the owner can update, unshare or delete', async () => {
    await db.transaction(async trx => {
      await trx.raw(`
        CREATE TEMP TABLE users ON COMMIT DROP AS SELECT * FROM public.users WITH NO DATA;
        CREATE TEMP TABLE dashboard_views (LIKE public.dashboard_views INCLUDING ALL) ON COMMIT DROP;
      `);
      await trx('users').insert({ tenant, user_id: viewer.user_id, first_name: 'Alex' });
      const input = { name: 'Morning', layout: overview, shared: false };
      const id = await saveView(trx, tenant, viewer.user_id, input);
      expect(await listViews(trx, tenant, viewer.user_id)).toMatchObject([{ id, owned: true, ...input }]);
      expect(await listViews(trx, tenant, teammate)).toEqual([]);
      await saveView(trx, tenant, viewer.user_id, { ...input, id, shared: true });
      expect(await listViews(trx, tenant, teammate)).toMatchObject([{ id, owned: false, owner: 'Alex' }]);
      expect(await listViews(trx, other, viewer.user_id)).toEqual([]);
      await expect(saveView(trx, tenant, teammate, { ...input, id })).rejects.toThrow();
      await expect(deleteView(trx, other, viewer.user_id, id)).rejects.toThrow();
      await expect(deleteView(trx, tenant, teammate, id)).rejects.toThrow();
      await saveView(trx, tenant, viewer.user_id, { ...input, id });
      expect(await listViews(trx, tenant, teammate)).toEqual([]);
      await deleteView(trx, tenant, viewer.user_id, id);
      expect(await listViews(trx, tenant, viewer.user_id)).toEqual([]);
    });
  });

  it('uses viewer, status, period and tenant boundaries with bounded read-only queries', async () => {
    await db.transaction(async trx => {
      for (const table of ['tickets', 'statuses', 'boards', 'time_entries', 'invoices', 'invoice_payments', 'opportunities']) {
        await trx.raw('CREATE TEMP TABLE ?? ON COMMIT DROP AS SELECT * FROM public.?? WITH NO DATA', [table, table]);
      }
      const open = randomUUID(), closed = randomUUID(), board = randomUUID();
      const yesterday = new Date('2026-11-07T12:00:00Z');
      const old = new Date('2026-10-01T12:00:00Z');
      await trx('statuses').insert([{ tenant, status_id: open, is_closed: false }, { tenant, status_id: closed, is_closed: true }]);
      await trx('boards').insert({ tenant, board_id: board, board_name: 'Support' });
      const ticket = { tenant, status_id: open, board_id: board, title: 'Test' };
      await trx('tickets').insert([
        { ...ticket, ticket_id: randomUUID(), due_date: yesterday, assigned_to: viewer.user_id },
        ...Array.from({ length: 12 }, () => ({ ...ticket, ticket_id: randomUUID() })),
        { ...ticket, ticket_id: randomUUID(), status_id: closed, closed_at: yesterday },
        { ...ticket, ticket_id: randomUUID(), status_id: closed, closed_at: old },
        { ...ticket, ticket_id: randomUUID(), tenant: other },
      ]);
      const entry = { tenant, user_id: viewer.user_id, start_time: new Date('2026-11-01T11:00Z'), end_time: new Date('2026-11-01T13:30Z') };
      await trx('time_entries').insert([entry, { ...entry, user_id: teammate }, { ...entry, tenant: other }]);
      const usd = randomUUID(), eur = randomUUID();
      await trx('invoices').insert([{ tenant, invoice_id: usd, currency_code: 'USD' }, { tenant, invoice_id: eur, currency_code: 'EUR' }]);
      const payment = { tenant, invoice_id: usd, payment_date: yesterday, amount: 5000 };
      await trx('invoice_payments').insert([payment, { ...payment, amount: -1500 }, { ...payment, invoice_id: eur }, { ...payment, payment_date: old }]);
      const deal = { tenant, opportunity_id: randomUUID(), title: 'New office', stage: 'qualified', status: 'open', expected_close_date: '2026-12-02' };
      await trx('opportunities').insert([deal, { ...deal, tenant: other }, { ...deal, status: 'won' }]);

      const queries: string[] = [];
      trx.on('query', ({ sql }) => queries.push(sql));
      const { data } = await readMetrics(trx, tenant, viewer, overview, now);
      expect(data).toMatchObject({
        open: { count: 13, overdue: 1, unassigned: 12 }, closed: 1,
        boards: [{ name: 'Support', count: 13 }], hours: 1.5,
        payments: [{ currency: 'EUR', cents: 5000 }, { currency: 'USD', cents: 3500 }],
        pipeline: [{ stage: 'qualified', count: 1 }],
      });
      expect(data.queue).toHaveLength(10);
      expect(data.queue?.[0].overdue).toBe(true);
      expect(queries.every(sql => /^select/i.test(sql))).toBe(true);
      expect(queries.filter(sql => sql.includes('from "tickets"'))).toHaveLength(3);
      queries.length = 0;
      const mine = await readMetrics(trx, tenant, viewer, { ...overview, myTickets: true, widgets: [makeWidget('open')] }, now);
      expect(mine.data).toEqual({ open: { count: 1, overdue: 1, unassigned: 0 } });
      expect(queries.join(' ')).not.toMatch(/invoice_payments|opportunities|time_entries|join "boards"/);
      const deals = await readMetrics(trx, tenant, viewer, { ...overview, widgets: [makeWidget('deals')] }, now);
      expect(deals.data).toEqual({ deals: [{ id: deal.opportunity_id, title: deal.title, stage: deal.stage, close: '2026-12-02' }] });
      // A shared view without the personal filter must still obey an assigned-only bundle.
      for (const table of ['authorization_bundles', 'authorization_bundle_assignments', 'authorization_bundle_revisions', 'authorization_bundle_rules']) {
        await trx.raw('CREATE TEMP TABLE ?? ON COMMIT DROP AS SELECT * FROM public.?? WITH NO DATA', [table, table]);
      }
      const bundle = { tenant, bundle_id: randomUUID() };
      const revision = { ...bundle, revision_id: randomUUID() };
      await trx('authorization_bundles').insert({ ...bundle, status: 'active', published_revision_id: revision.revision_id });
      await trx('authorization_bundle_assignments').insert({ ...bundle, target_type: 'user', target_id: viewer.user_id, status: 'active' });
      await trx('authorization_bundle_revisions').insert({ ...revision, baseline: 'open' });
      await trx('authorization_bundle_rules').insert({
        ...revision, rule_id: randomUUID(), resource_type: 'ticket', action: 'read', template_key: 'assigned', config: {},
      });
      const restricted = await readMetrics(trx, tenant, viewer, overview, now);
      expect(restricted.data.open?.count).toBe(1);
      expect(restricted.data.closed).toBe(0);
      expect(restricted.data.boards).toEqual([{ name: 'Support', count: 1 }]);
      expect(restricted.data.queue).toHaveLength(1);

      permissions.clear();
      queries.length = 0;
      expect(await readMetrics(trx, tenant, viewer, overview, now)).toEqual({ available: [], data: {} });
      expect(queries).toEqual([]);
    });
  });
});
