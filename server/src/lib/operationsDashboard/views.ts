import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { widgetKinds, type DashboardView, type ViewInput } from './model';

const widgetSchema = z.object({
  kind: z.enum(widgetKinds),
  width: z.number().int().min(1).max(4),
  height: z.number().int().min(1).max(3),
}).strict();

export const viewSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(80),
  shared: z.boolean(),
  layout: z.object({
    days: z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(90)]),
    myTickets: z.boolean(),
    widgets: z.array(widgetSchema).min(1).max(widgetKinds.length)
      .refine(items => new Set(items.map(item => item.kind)).size === items.length),
  }).strict(),
}).strict();

export async function listViews(knex: Knex, tenant: string, userId: string): Promise<DashboardView[]> {
  const db = tenantDb(knex, tenant);
  const query = db.table('dashboard_views as v');
  db.tenantJoin(query, 'users as u', 'v.owner_id', 'u.user_id');
  const rows = await query
    .where(builder => builder.where('v.owner_id', userId).orWhere('v.shared', true))
    .select('v.view_id as id', 'v.owner_id', 'v.name', 'v.layout', 'v.shared', 'u.first_name', 'u.last_name')
    .orderBy(['v.name', 'v.view_id']);
  return rows.map(row => ({
    id: row.id,
    name: row.name,
    shared: row.shared,
    owned: row.owner_id === userId,
    owner: [row.first_name, row.last_name].filter(Boolean).join(' '),
    layout: row.layout,
  }));
}

export async function saveView(knex: Knex, tenant: string, userId: string, input: ViewInput) {
  const { id, ...values } = viewSchema.parse(input);
  const views = tenantDb(knex, tenant).table('dashboard_views');
  if (id) {
    const changed = await views.where({ view_id: id, owner_id: userId }).update(values);
    if (!changed) throw new Error('Dashboard view unavailable');
    return id;
  }
  const viewId = randomUUID();
  await views.insert({ tenant, view_id: viewId, owner_id: userId, ...values });
  return viewId;
}

export async function deleteView(knex: Knex, tenant: string, userId: string, id: string) {
  const removed = await tenantDb(knex, tenant).table('dashboard_views')
    .where({ view_id: z.string().uuid().parse(id), owner_id: userId }).delete();
  if (!removed) throw new Error('Dashboard view unavailable');
}
