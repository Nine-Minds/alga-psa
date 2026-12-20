import type { Knex } from 'knex';
import { z } from 'zod';
import { getEventBus } from '@alga-psa/event-bus';
import { runWithTenant } from '@alga-psa/db';
import { getConnection } from '@/lib/db/db';
import { requireTicketAccess } from './access';
import { catalog, EventError, post } from './protocol';
import { destination, expire, type Subscription } from './subscriptions';

const busEvent = z.object({
  id: z.string().guid(), timestamp: z.string().datetime({ offset: true }),
  eventType: z.enum(Object.keys(catalog) as [keyof typeof catalog, ...(keyof typeof catalog)[]]),
  payload: z.object({
    tenantId: z.string().min(1), ticketId: z.string().guid(), commentId: z.string().guid().optional(),
    comment: z.object({ id: z.string().guid(), isInternal: z.boolean().optional() }).optional(),
  }),
});

export async function enqueue(raw: unknown) {
  const parsed = busEvent.safeParse(raw);
  if (!parsed.success) return;
  const { eventType, id, timestamp, payload } = parsed.data;
  const tenant = payload.tenantId;
  const comment = eventType === 'TICKET_COMMENT_ADDED';
  const commentId = comment ? payload.commentId ?? payload.comment?.id : null;
  if (comment && (!commentId || payload.comment?.isInternal)) return;
  const db = await getConnection(tenant);
  const name = catalog[eventType][0];
  // Only store identifiers. The live ticket and author are checked again on
  // every attempt. An event from before a subscription must never be replayed.
  await db.transaction(async trx => {
    const subs = await trx<Subscription>('mcp_event_subscriptions')
      .where({ tenant, name, paused: false }).where('expires_at', '>', trx.fn.now())
      .where('created_at', '<=', timestamp).forShare();
    if (!subs.length) return;
    const ticket = await trx('tickets').where({ tenant, ticket_id: payload.ticketId })
      .first('ticket_id', 'board_id', 'client_id', 'priority_id', 'status_id', 'assigned_to');
    if (!ticket) return;
    const jobs = subs.filter(s => Object.entries(s.filters).every(([k, v]) => ticket[k] === v))
      .map(s => ({
        tenant, subscription_id: s.id, event_id: id, ticket_id: payload.ticketId,
        occurred_at: timestamp, comment_id: commentId,
      }));
    if (jobs.length) await trx('mcp_event_deliveries').insert(jobs)
      .onConflict(['tenant', 'subscription_id', 'event_id']).ignore();
  });
}

interface Job {
  tenant: string; subscription_id: string; event_id: string; occurred_at: Date;
  ticket_id: string; comment_id: string | null; attempts: number;
}
const key = (j: Job) => ({ tenant: j.tenant, subscription_id: j.subscription_id, event_id: j.event_id });

async function claim(db: Knex): Promise<Job[]> {
  return db.transaction(async trx => {
    const rows = await trx<Job>('mcp_event_deliveries')
      .whereIn('state', ['pending', 'sending']).where('due_at', '<=', trx.fn.now())
      .orderBy('due_at').forUpdate().skipLocked().limit(8);
    if (!rows.length) return [];
    return trx('mcp_event_deliveries')
      .whereIn(['tenant', 'subscription_id', 'event_id'], rows.map(j => [j.tenant, j.subscription_id, j.event_id]))
      .update({
        attempts: trx.raw('attempts + 1'), state: 'sending', updated_at: trx.fn.now(),
        due_at: new Date(Date.now() + 120_000),
      }).returning('*');
  });
}

async function send(db: Knex, job: Job) {
  const { tenant, subscription_id, event_id, ticket_id, comment_id } = job;
  const row = await db<Subscription>('mcp_event_subscriptions').where({ tenant, id: subscription_id, paused: false })
    .where('expires_at', '>', db.fn.now()).first();
  if (!row) return { state: 'skipped' };
  const owner = { tenant, kind: row.owner_kind, connectionId: row.connection_id, userId: row.user_id };
  const target = await destination(row);
  await requireTicketAccess(db, owner, row.filters, ticket_id, comment_id);
  const { status, ok } = await post(target, event_id, subscription_id, {
    eventId: event_id, name: row.name, timestamp: job.occurred_at.toISOString(),
    data: { ticket_id, subscription_id, ...(comment_id && { comment_id }) },
  });
  if (status === 410) {
    await db('mcp_event_subscriptions').where({ tenant, id: subscription_id, destination: row.destination }).update({ paused: true });
  }
  const retry = status === 408 || status === 429 || status >= 500;
  return { state: ok ? 'delivered' : retry ? 'pending' : 'failed', http_status: status };
}

async function processJob(db: Knex, job: Job) {
  let outcome: { state: string; http_status?: number };
  try {
    outcome = await runWithTenant(job.tenant, () => send(db, job));
  } catch (error) {
    // Never log request bodies, destination URLs or provider exceptions.
    outcome = { state: error instanceof EventError && error.code === -32003 ? 'skipped'
      : error instanceof EventError && error.reason === 'invalid_url' ? 'failed' : 'pending' };
  }
  if (outcome.state === 'pending' && job.attempts >= 6) outcome.state = 'failed';
  await db('mcp_event_deliveries').where({ ...key(job), attempts: job.attempts, state: 'sending' })
    .update({
      ...outcome, http_status: outcome.http_status ?? null, updated_at: db.fn.now(),
      due_at: new Date(Date.now() + Math.min(300_000, 5000 * 2 ** (job.attempts - 1))),
    });
}

export async function drain(db: Knex) {
  const jobs = await claim(db);
  await Promise.all(jobs.map(job => processJob(db, job)));
}

let timer: ReturnType<typeof setInterval> | undefined;
let busy = false;
let lastCleanup = 0;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const db = await getConnection(null);
    await drain(db);
    if (Date.now() - lastCleanup > 3_600_000) {
      await expire(db);
      lastCleanup = Date.now();
    }
  } catch {
    console.error('[MCP Events] Delivery queue unavailable. Check database connectivity and EE migrations.');
  } finally { busy = false; }
}

const eventTypes = Object.keys(catalog) as (keyof typeof catalog)[];
export async function registerMcpEvents() {
  if (timer) return;
  for (const type of eventTypes) await getEventBus().subscribe(type, enqueue, { subscriberId: 'mcp-events' });
  timer = setInterval(tick, 3000);
  timer.unref();
  void tick();
}
export async function unregisterMcpEvents() {
  clearInterval(timer);
  timer = undefined;
  for (const type of eventTypes) await getEventBus().unsubscribe(type, enqueue);
}
