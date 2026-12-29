import type { Knex } from 'knex';
import { checkMultiplePermissions } from '@alga-psa/auth/rbac';
import { createTicketRelationshipSqlAdapter } from '@alga-psa/authorization/clientScopeSqlAdapters';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { applyReadScope, resolveNarrowedReadScope } from '@alga-psa/authorization/readScope';
import { areRecordFieldsVisible } from '@alga-psa/authorization/recordProjection';
import { tenantDb } from '@alga-psa/db';
import { createTimeEntryRelationshipSqlAdapter } from '@alga-psa/scheduling/lib/timeEntryAuthorizationSql';
import type { IUserWithRoles } from '@alga-psa/types';
import { widgetKinds, type DashboardData, type Layout, type WidgetKind } from './model';

const resources = {
  open: 'ticket', closed: 'ticket', boards: 'ticket', queue: 'ticket',
  hours: 'time_entry', payments: 'billing', pipeline: 'opportunities', deals: 'opportunities',
} as const;

const ticketFields = {
  open: ['status_id', 'due_date', 'assigned_to', 'assigned_team_id'],
  closed: ['status_id', 'closed_at'],
  boards: ['status_id', 'board_name'],
  queue: ['status_id', 'ticket_id', 'ticket_number', 'title', 'due_date', 'response_state', 'entered_at'],
};

export async function readMetrics(
  knex: Knex, tenant: string, user: IUserWithRoles, layout: Layout, now: Date,
) {
  const checks = [...new Set(Object.values(resources))].map(resource => ({ resource, action: 'read' }));
  const results = await checkMultiplePermissions(user, checks, knex);
  const granted = new Set(results.filter(r => r.granted).map(r => r.resource));
  const available = new Set(widgetKinds.filter(kind => granted.has(resources[kind])));
  const wanted = (kind: WidgetKind) => available.has(kind) && layout.widgets.some(w => w.kind === kind);
  const db = tenantDb(knex, tenant);
  const requestCache = new RequestLocalAuthorizationCache();
  const scopeFor = (resourceType: string) =>
    resolveNarrowedReadScope(knex, { tenant, user, resourceType, requestCache });
  const since = new Date(now.getTime() - layout.days * 86_400_000);
  const data: DashboardData = {};

  // Resolve each selected resource once. Never aggregate fields the viewer cannot see.
  if (widgetKinds.some(kind => resources[kind] === 'ticket' && wanted(kind))) {
    const scope = await scopeFor('ticket');
    const base = db.table('tickets as t');
    db.tenantJoin(base, 'statuses as s', 't.status_id', 's.status_id');
    if (scope) {
      applyReadScope(base, scope, { resourceType: 'ticket', adapter: createTicketRelationshipSqlAdapter('t') });
      const hidden = scope.bundleRules.flatMap(rule => rule.redactedFields ?? []);
      for (const kind of Object.keys(ticketFields) as Array<keyof typeof ticketFields>) {
        const fields = [...ticketFields[kind], ...(layout.myTickets ? ['assigned_to'] : [])];
        if (!areRecordFieldsVisible('ticket', fields, hidden)) available.delete(kind);
      }
    }
    if (layout.myTickets) base.where('t.assigned_to', user.user_id);
    const open = base.clone().where('s.is_closed', false);
    if (wanted('open') || wanted('closed')) {
      const totals = base.clone();
      const columns: Knex.Raw[] = [];
      if (wanted('open')) {
        columns.push(knex.raw(`
          count(*) filter (where not s.is_closed) as open,
          count(*) filter (where not s.is_closed and t.due_date < ?) as overdue,
          count(*) filter (where not s.is_closed and t.assigned_to is null and t.assigned_team_id is null) as unassigned
        `, [now]));
      }
      if (wanted('closed')) {
        columns.push(knex.raw('count(*) filter (where s.is_closed) as closed'));
      }
      totals.where(q => {
        if (wanted('open')) q.where('s.is_closed', false);
        if (wanted('closed')) q.orWhere(b => b.where('s.is_closed', true).whereBetween('t.closed_at', [since, now]));
      });
      const row = await totals.select(columns).first();
      if (wanted('open')) data.open = { count: Number(row.open), overdue: Number(row.overdue), unassigned: Number(row.unassigned) };
      if (wanted('closed')) data.closed = Number(row.closed);
    }
    if (wanted('queue')) {
      const rows = await open.clone()
        .select('t.ticket_id', 't.ticket_number', 't.title', 't.due_date')
        .orderByRaw("case when t.due_date < ? then 0 when t.response_state = 'awaiting_internal' then 1 else 2 end", [now])
        .orderBy('t.due_date', 'asc', 'last').orderBy('t.entered_at').orderBy('t.ticket_id').limit(10);
      data.queue = rows.map(row => ({
        id: row.ticket_id, number: row.ticket_number, title: row.title,
        due: row.due_date ? new Date(row.due_date).toISOString() : null,
        overdue: !!row.due_date && new Date(row.due_date) < now,
      }));
    }
    if (wanted('boards')) {
      const byBoard = open.clone();
      db.tenantJoin(byBoard, 'boards as b', 't.board_id', 'b.board_id', { type: 'left' });
      const rows = await byBoard.select('b.board_name').count('* as total')
        .groupBy('b.board_name').orderBy('total', 'desc').orderBy('b.board_name').limit(10);
      data.boards = rows.map(row => ({ name: row.board_name, count: Number(row.total) }));
    }
  }

  if (wanted('hours')) {
    const scope = await scopeFor('time_entry');
    const hidden = scope?.bundleRules.flatMap(rule => rule.redactedFields ?? []) ?? [];
    if (!areRecordFieldsVisible('time_entry', ['start_time', 'end_time', 'user_id'], hidden)) {
      available.delete('hours');
    } else {
      const entries = db.table('time_entries').where('user_id', user.user_id)
        .where('end_time', '>', since).where('start_time', '<', now).whereRaw('end_time > start_time');
      if (scope) applyReadScope(entries, scope, {
        resourceType: 'time_entry', adapter: createTimeEntryRelationshipSqlAdapter(user.user_id),
      });
      // Clip entries crossing either edge. Billable duration may include rounding or adjustments.
      const row = await entries.select(knex.raw(
        'sum(extract(epoch from (least(end_time, ?) - greatest(start_time, ?)))) / 3600 as hours', [now, since],
      )).first();
      data.hours = Number(row.hours ?? 0);
    }
  }
  if (wanted('payments')) {
    const scope = await scopeFor('billing');
    if (scope?.bundleRules.some(rule => rule.constraintKey === 'hide_sensitive_fields')) {
      available.delete('payments');
    } else {
      const payments = db.table('invoice_payments as p').whereBetween('p.payment_date', [since, now]);
      db.tenantJoin(payments, 'invoices as i', 'p.invoice_id', 'i.invoice_id');
      if (scope) applyReadScope(payments, scope, {
        resourceType: 'billing',
        adapter: { clientColumn: 'i.client_id', applyAssignedUsers: q => { q.whereRaw('false'); } },
      });
      // Reversals are negative payment rows. Never combine different currencies.
      const currency = knex.raw("upper(coalesce(nullif(i.currency_code, ''), 'USD'))");
      const rows = await payments.select({ currency }).sum('p.amount as cents').groupBy(currency).orderBy('currency');
      data.payments = rows.map(row => ({ currency: row.currency, cents: Number(row.cents) }));
    }
  }
  if (wanted('pipeline')) {
    const rows = await db.table('opportunities').where('status', 'open')
      .select('stage').count('* as total').groupBy('stage');
    data.pipeline = rows.map(row => ({ stage: row.stage, count: Number(row.total) }));
  }
  if (wanted('deals')) {
    const rows = await db.table('opportunities').where('status', 'open').whereNotNull('expected_close_date')
      .select('opportunity_id', 'title', 'stage', knex.raw("to_char(expected_close_date, 'YYYY-MM-DD') as close"))
      .orderBy('expected_close_date').orderBy('opportunity_id').limit(10);
    data.deals = rows.map(row => ({ id: row.opportunity_id, title: row.title, stage: row.stage, close: row.close }));
  }
  return { data, available: [...available] };
}
