import type { Knex } from 'knex';
import { getConnection } from '@/lib/db/db';
import { decryptCredentialValue, encryptCredentialValues, type CredentialEncryptionScheme } from '../../credentials/encryption';
import { activeConnection, reader, requireBoard, requireTicketAccess } from './access';
import { DAY, denied, EventError, parseSubscription, verify, type Owner, type Filters, type Destination } from './protocol';

export interface Subscription {
  id: string;
  tenant: string;
  connection_id: string;
  owner_kind: Owner['kind'];
  user_id: string;
  name: string;
  filters: Filters;
  verified_at: Date;
  expires_at: Date;
  paused: boolean;
  destination: string;
  scheme: CredentialEncryptionScheme;
}

export function owned(db: Knex, owner: Owner) {
  return db<Subscription>('mcp_event_subscriptions')
    .where({ tenant: owner.tenant, user_id: owner.userId, owner_kind: owner.kind, connection_id: owner.connectionId });
}

export async function destination(row: Subscription): Promise<Destination> {
  const plaintext = await decryptCredentialValue(row.destination, row.scheme);
  if (!plaintext) throw new Error('Missing destination');
  const { id, ...value } = JSON.parse(plaintext);
  if (id !== row.id) throw new Error('Destination mismatch');
  return value;
}

export async function subscribe(db: Knex, owner: Owner, params: unknown, stop: boolean) {
  const { id, url, secret, filters, name, ttl } = parseSubscription(owner, params, stop);
  if (stop) {
    await owned(db, owner).where({ id }).del();
    return {};
  }
  if (filters.ticket_id) {
    await requireTicketAccess(db, owner, { board_id: filters.board_id }, filters.ticket_id);
  } else {
    await requireBoard(db, await reader(db, owner), filters.board_id);
  }
  const existing = await owned(db, owner).where({ id }).first();
  const next: Destination = { url, secret: secret! };
  const now = Date.now();
  // Never hold an open DB transaction across the outbound challenge.
  const refresh = existing && existing.expires_at.getTime() > now;
  const cached = refresh && existing.verified_at.getTime() > now - 5 * 60_000;
  if (!cached) await verify(next, id);
  if (refresh) {
    const old = await destination(existing);
    if (old.secret !== secret) {
      next.previous = old.secret;
      next.rotateUntil = now + 5 * 60_000;
    } else if (old.previous && old.rotateUntil && old.rotateUntil > now) {
      next.previous = old.previous;
      next.rotateUntil = old.rotateUntil;
    }
  }
  const sealed = await encryptCredentialValues({ password: JSON.stringify({ id, ...next }), otpSecret: null });
  const expires = new Date(Date.now() + ttl);
  const values = {
    destination: sealed.passwordCiphertext!, scheme: sealed.scheme,
    verified_at: cached ? existing.verified_at : new Date(), expires_at: expires,
  };
  await db.transaction(async trx => {
    if (!await activeConnection(trx, owner).forUpdate().first()) denied();
    const current = await owned(trx, owner).where({ id }).forUpdate().first();
    if (existing && !current) denied();
    if (current && current.expires_at.getTime() > Date.now()) {
      // Preserve a user's manual pause across automatic refresh.
      await owned(trx, owner).where({ id }).update(values);
    } else {
      if (current) await owned(trx, owner).where({ id }).del();
      const active = await owned(trx, owner).where('expires_at', '>', trx.fn.now()).select('id').limit(50);
      if (active.length >= 50) throw new EventError(-32000, 'Subscription limit reached');
      await trx('mcp_event_subscriptions').insert({
        id, tenant: owner.tenant, user_id: owner.userId, owner_kind: owner.kind, connection_id: owner.connectionId, name, filters, ...values,
      });
    }
  });
  return { id, refreshBefore: expires.toISOString(), cursor: null, truncated: false };
}

function managed(db: Knex, tenant: string, userId: string, includeServices: boolean) {
  return db('mcp_event_subscriptions').where({ tenant }).where(scope => {
    scope.where({ user_id: userId });
    // Service users cannot open Settings. Only an internal tenant admin can
    // manage their subscriptions. Other people's connections stay private.
    if (includeServices) scope.orWhereIn('user_id',
      db('users').select('user_id').where({ tenant, user_type: 'service' }));
  });
}

export async function listSubscriptions(tenant: string, userId: string, includeServices = false) {
  const db = await getConnection(tenant);
  const rows = await managed(db, tenant, userId, includeServices)
    .select('id', 'name', 'filters', 'expires_at', 'paused', 'owner_kind', 'connection_id').orderBy('created_at', 'desc');
  const recent = await db('mcp_event_deliveries').where({ tenant }).whereIn('state', ['delivered', 'failed']).whereIn('subscription_id', rows.map(r => r.id))
    .select('subscription_id', 'state', 'attempts', 'updated_at', 'http_status')
    .orderBy('updated_at', 'desc').limit(50);
  return rows.map(row => ({ ...row, recent: recent.filter(r => r.subscription_id === row.id).slice(0, 5) }));
}

export async function manageSubscription(tenant: string, userId: string, id: string, action: 'pause' | 'resume' | 'stop', includeServices = false) {
  const db = await getConnection(tenant);
  const query = managed(db, tenant, userId, includeServices).where({ id });
  if (action === 'stop') return query.del();
  return query.update({ paused: action === 'pause' });
}

export async function expire(db: Knex) {
  await db('mcp_event_subscriptions').where('expires_at', '<=', db.fn.now()).del();
  await db('mcp_event_deliveries').where('updated_at', '<', new Date(Date.now() - 30 * DAY)).del();
}
