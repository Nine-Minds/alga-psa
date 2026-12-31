import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hasApiContextPermission } from '@/lib/api/middleware/apiContextPermission';
import { getConnection } from '@/lib/db/db';
import { webhookModel } from '@/lib/webhooks/webhookModel';
import { canReadBoard, isConnectionActive, readTicket, resolveReader, type Reader } from './access';
import type { Dialect, DialectName } from './dialects';
import { toEventFilter } from './filters';
import type { McpEventsOwner } from './owner';
import {
  assertCallbackUrl,
  forbidden,
  grantTtlMs,
  invalidParams,
  methodNotFound,
  parseSecret,
  parseTarget,
  resourceExhausted,
  subscriptionKey,
  type SubscriptionTarget,
} from './protocol';
import { lockTenantSubscriptions, readMcpEventsEnabled } from './settings';
import { verifyCallback } from './verification';

const VERIFICATION_TTL_MS = 24 * 3_600_000;

export interface SubscriptionCaps {
  perOwnerUser: number;
  perTenant: number;
}

const DEFAULT_CAPS: SubscriptionCaps = { perOwnerUser: 50, perTenant: 500 };

export interface SubscribeOptions {
  dialect: Dialect;
  /** Null when the client did not say; a renewal then keeps the stored dialect. */
  signalled: DialectName | null;
  /** Told as soon as they are known, so a refused call is audited correctly too. */
  onRow?: (row: { webhookId: string; renewal: boolean }) => void;
  caps?: SubscriptionCaps;
}

type StoredRow = { webhook_id: string; expires_at: Date | null };

const ownedRows = (db: Knex, owner: McpEventsOwner) => tenantDb(db, owner.tenant).table('webhooks').where({
  owner_kind: owner.ownerKind,
  owner_user_id: owner.ownerUserId,
  owner_connection_id: owner.ownerConnectionId,
});

const findRow = (db: Knex, owner: McpEventsOwner, key: string): Promise<StoredRow | undefined> =>
  ownedRows(db, owner).where({ subscription_key: key }).first('webhook_id', 'expires_at');

const isLive = (row: StoredRow | undefined): row is StoredRow =>
  Boolean(row && (!row.expires_at || new Date(row.expires_at) > new Date()));

/** Paused rows count: pausing must not make room for more. */
async function assertBelowCaps(db: Knex, owner: McpEventsOwner, caps: SubscriptionCaps): Promise<void> {
  const live = () => tenantDb(db, owner.tenant).table('webhooks')
    .whereNot('owner_kind', 'tenant')
    .where((query) => query.whereNull('expires_at').orWhere('expires_at', '>', new Date()));
  const count = async (query: Knex.QueryBuilder) => Number((await query.count('* as count').first()).count);

  if (await count(live().where({ owner_user_id: owner.ownerUserId })) >= caps.perOwnerUser) {
    throw resourceExhausted('subscriptions', { max: caps.perOwnerUser });
  }
  if (await count(live()) >= caps.perTenant) {
    throw resourceExhausted('subscriptions', { max: caps.perTenant });
  }
}

async function requireSubscriber(db: Knex, owner: McpEventsOwner, dialect: Dialect): Promise<Reader> {
  const { tenant } = owner;
  const reader = await resolveReader(db, owner);
  if (typeof reader === 'string') throw forbidden(dialect);
  if (!await hasApiContextPermission({ tenant, userId: owner.ownerUserId, user: reader }, 'mcp_event', 'subscribe', db)) {
    throw forbidden(dialect);
  }
  return reader;
}

/** Every refusal looks the same to the caller, so it cannot probe for boards or tickets. */
async function requireBoardAndTicket(
  db: Knex,
  reader: Reader,
  tenant: string,
  { args: { board_id: boardId, ticket_id: ticketId } }: SubscriptionTarget,
  dialect: Dialect,
): Promise<void> {
  if (!await canReadBoard(db, reader, tenant, boardId)) throw forbidden(dialect);
  if (ticketId) {
    const ticket = await readTicket(db, reader, tenant, ticketId);
    if (typeof ticket === 'string') throw forbidden(dialect);
    if (ticket.boardId !== boardId) throw invalidParams('Invalid params: the ticket is not on this board');
  }
}

/** When this owner last proved this URL, if that still counts. */
async function cachedVerification(db: Knex, owner: McpEventsOwner, url: string): Promise<string | null> {
  const rows: Array<{ verified_at: string | null }> = await ownedRows(db, owner)
    .where({ url })
    .select(db.raw(`subscription_meta->>'verified_at' as verified_at`));
  const latest = rows.map((row) => row.verified_at).filter((value) => value !== null).sort().pop();
  return latest && Date.now() - Date.parse(latest) < VERIFICATION_TTL_MS ? latest : null;
}

export async function subscribe(owner: McpEventsOwner, params: unknown, options: SubscribeOptions) {
  const { dialect, signalled, onRow, caps = DEFAULT_CAPS } = options;
  const { tenant } = owner;
  const db = await getConnection(tenant);

  const reader = await requireSubscriber(db, owner, dialect);
  const target = parseTarget(params);
  await requireBoardAndTicket(db, reader, tenant, target, dialect);
  assertCallbackUrl(target.url);
  const secret = parseSecret(params);
  const ttlMs = grantTtlMs(params, dialect);
  const key = subscriptionKey(owner, target);

  // Checked here to spare the callback a pointless challenge, and again under the lock.
  const existing = await findRow(db, owner, key);
  if (isLive(existing)) onRow?.({ webhookId: existing.webhook_id, renewal: true });
  else await assertBelowCaps(db, owner, caps);

  let verifiedAt = await cachedVerification(db, owner, target.url);
  if (!verifiedAt) {
    await verifyCallback(owner, { url: target.url, secret, subscriptionId: key }, dialect);
    verifiedAt = new Date().toISOString();
  }

  const expiresAt = new Date(Date.now() + ttlMs);
  const { row, renewal } = await db.transaction(async (trx) => {
    await lockTenantSubscriptions(trx, tenant);
    // The switch may have gone off, and paused every row, while the callback answered.
    if (!await readMcpEventsEnabled(trx, tenant)) throw methodNotFound('events/subscribe');

    const meta = { event_name: target.name, arguments: target.args, verified_at: verifiedAt };
    const current = await findRow(trx, owner, key);
    const renewed = isLive(current)
      ? await webhookModel.renewMcpSubscription({
        tenant,
        webhookId: current.webhook_id,
        expiresAt,
        signingSecret: secret,
        meta: { ...meta, ...(signalled ? { dialect: signalled } : {}) },
      }, trx)
      : null;
    if (renewed) return { row: renewed, renewal: true };

    if (current) await webhookModel.delete(current.webhook_id, tenant, trx);
    await assertBelowCaps(trx, owner, caps);
    const created = await webhookModel.insert({
      tenant,
      name: `MCP: ${target.name}`,
      url: target.url,
      eventTypes: [target.name],
      eventFilter: toEventFilter(target.name, target.args) as Record<string, unknown>,
      signingSecret: secret,
      createdByUserId: owner.ownerUserId,
      ownerKind: owner.ownerKind,
      ownerUserId: owner.ownerUserId,
      ownerConnectionId: owner.ownerConnectionId,
      expiresAt,
      deliveryProfile: 'mcp_events',
      payloadMode: 'ids_only',
      subscriptionKey: key,
      subscriptionMeta: { ...meta, dialect: dialect.name },
    }, trx);
    return { row: created, renewal: false };
  });
  onRow?.({ webhookId: row.webhookId, renewal });

  // After the commit, so a revocation that ran meanwhile either saw this row or is seen here.
  if (!await isConnectionActive(db, owner)) {
    await webhookModel.delete(row.webhookId, tenant);
    throw forbidden(dialect);
  }

  return {
    resultType: 'complete',
    id: key,
    refreshBefore: expiresAt.toISOString(),
    // These events have no replay: there is no position to resume from and nothing was cut off.
    cursor: null,
    truncated: false,
    ...(renewal ? { deliveryStatus: { active: row.isActive } } : {}),
  };
}

/** No permission check: an owner who lost access may still stop its own subscription. */
export async function unsubscribe(owner: McpEventsOwner, params: unknown): Promise<{ webhookId: string | null }> {
  const db = await getConnection(owner.tenant);
  const row = await findRow(db, owner, subscriptionKey(owner, parseTarget(params)));
  if (row) await webhookModel.delete(row.webhook_id, owner.tenant);
  return { webhookId: row?.webhook_id ?? null };
}
