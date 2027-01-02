import type { Knex } from 'knex';
import { assertSafeHttpsUrl, isBlockedAddress, safeFetch, UrlFetchError, type SafeFetchDeps } from '@/lib/net/safeFetch';
import { tenantDb } from '@alga-psa/db';
import { getConnection } from '@/lib/db/db';

/**
 * CIMD (Client ID Metadata Documents) client resolution. The OAuth `client_id`
 * IS an https URL that hosts a JSON metadata document; we fetch + validate it and
 * cache the result in `mcp_oauth_clients`. No DCR write endpoint exists, so this
 * is the only way clients enter the system. The fetch is SSRF-hardened.
 */

const FETCH_TIMEOUT_MS = 4000;
const MAX_DOC_BYTES = 64 * 1024;
export const CLIENT_CACHE_CAPACITY = 2048;
const MAX_CLIENT_ID_BYTES = 2048;
const CACHE_TTL_MS = 10 * 60 * 1000;

export interface OAuthClient {
  clientId: string;
  clientName: string | null;
  redirectUris: string[];
}

interface ClientRow {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[] | string;
  metadata: unknown;
  last_seen_at: Date | string | null;
  expires_at: Date | string | null;
}

export class ClientResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientResolutionError';
  }
}

const publicClientHost = (host: string) => !host.endsWith('.local') && !host.endsWith('.internal');

export const isPrivateAddress = isBlockedAddress;

export async function assertPublicHttpsUrl(raw: string): Promise<URL> {
  try {
    const url = new URL(raw);
    if (!publicClientHost(url.hostname)) throw new Error('Invalid host');
    return await assertSafeHttpsUrl(raw);
  } catch {
    throw new ClientResolutionError('client_id must be a public https URL.');
  }
}

export async function fetchClientMetadata(
  clientId: string,
  deps: SafeFetchDeps = {},
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<{ clientName: string | null; redirectUris: string[]; raw: unknown }> {
  let text: string;
  let url: URL;
  try {
    url = new URL(clientId);
    const result = await safeFetch(clientId, {
      maxBytes: MAX_DOC_BYTES,
      accept: 'application/json',
      totalTimeoutMs: timeoutMs,
      maxRedirects: 0,
      hostPolicy: publicClientHost,
    }, deps);
    text = result.bytes.toString('utf8');
  } catch (error) {
    if (error instanceof UrlFetchError && error.reason === 'too_large') {
      throw new ClientResolutionError('Client metadata document too large.');
    }
    throw new ClientResolutionError('Failed to fetch client metadata document.');
  }
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(text) as Record<string, unknown>;
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('Expected an object');
  } catch {
    throw new ClientResolutionError('Client metadata document is not valid JSON.');
  }
  const redirectUris = Array.isArray(doc.redirect_uris)
    ? (doc.redirect_uris.filter((u) => typeof u === 'string') as string[])
    : [];
  if (redirectUris.length === 0) {
    throw new ClientResolutionError('Client metadata document has no redirect_uris.');
  }
  // Per CIMD, the client_id (document URL) must equal the document's client_id.
  if (typeof doc.client_id === 'string' && doc.client_id !== url.toString()) {
    throw new ClientResolutionError('Client metadata client_id does not match the document URL.');
  }
  const clientName = typeof doc.client_name === 'string' ? doc.client_name.slice(0, 255) : null;
  return { clientName, redirectUris, raw: doc };
}

function rowToClient(row: ClientRow): OAuthClient {
  const uris = typeof row.redirect_uris === 'string' ? (JSON.parse(row.redirect_uris) as string[]) : row.redirect_uris;
  return { clientId: row.client_id, clientName: row.client_name, redirectUris: uris ?? [] };
}

/** Serialize capacity checks with cache writers and grant activation across app replicas. */
export async function lockClientCache(trx: Knex.Transaction): Promise<void> {
  await trx.raw('SELECT pg_advisory_xact_lock(?, ?)', [1296257104, 1]);
}

export async function resolveClient(clientId: string): Promise<OAuthClient> {
  if (Buffer.byteLength(clientId) > MAX_CLIENT_ID_BYTES) {
    throw new ClientResolutionError('client_id is too long.');
  }
  const knex = await getConnection(null);
  const cached = await knex<ClientRow>('mcp_oauth_clients').where({ client_id: clientId }).first();
  if (cached) {
    const expiresAt = cached.expires_at
      ? new Date(cached.expires_at).getTime()
      : cached.last_seen_at ? new Date(cached.last_seen_at).getTime() + CACHE_TTL_MS : 0;
    if (expiresAt > Date.now()) return rowToClient(cached);
  }

  // Network I/O happens outside the transaction.
  const { clientName, redirectUris, raw } = await fetchClientMetadata(clientId);
  await knex.transaction(async (trx) => {
    await lockClientCache(trx);
    const now = new Date();
    const clients = () => trx('mcp_oauth_clients');
    const evictable = () => clients().whereNot({ client_id: clientId }).whereNotExists(
      trx('mcp_oauth_grants').select(trx.raw('1'))
        .whereRaw('mcp_oauth_grants.client_id = mcp_oauth_clients.client_id')
        .whereNull('revoked_at'),
    );

    await evictable().where((query) => {
      query.where('expires_at', '<=', now).orWhere((legacy) => {
        legacy.whereNull('expires_at').where((seen) => {
          seen.whereNull('last_seen_at').orWhere('last_seen_at', '<=', new Date(now.getTime() - CACHE_TTL_MS));
        });
      });
    }).delete();

    const exists = await clients().where({ client_id: clientId }).first('client_id');
    const count = await clients().count('* as count').first();
    const needed = Number(count?.count) + (exists ? 0 : 1) - CLIENT_CACHE_CAPACITY;
    if (needed > 0) {
      const victims = await evictable().orderByRaw('last_seen_at ASC NULLS FIRST, client_id ASC')
        .limit(needed).pluck('client_id');
      if (victims.length < needed && !exists) {
        throw new ClientResolutionError('Client metadata cache is full.');
      }
      await clients().whereIn('client_id', victims).delete();
    }

    const fields = {
      client_name: clientName,
      redirect_uris: JSON.stringify(redirectUris),
      metadata: JSON.stringify(raw),
      last_seen_at: now,
      expires_at: new Date(now.getTime() + CACHE_TTL_MS),
    };
    await clients().insert({ client_id: clientId, source: 'cimd', ...fields })
      .onConflict('client_id').merge(fields);
  }, { isolationLevel: 'read committed' });

  return { clientId, clientName, redirectUris };
}

/** Exact-match redirect_uri validation against the client's declared set. */
export function validateRedirectUri(client: OAuthClient, redirectUri: string): boolean {
  return client.redirectUris.includes(redirectUri);
}

/** List the clients a user has authorized (for the Settings "connected clients" view). */
export async function listConnectedClients(
  tenant: string,
  userId: string,
): Promise<Array<{ grantId: string; clientId: string; clientName: string | null; consentedAt: string }>> {
  const knex = await getConnection(null);
  const rows = await knex('mcp_oauth_grants as g')
    .leftJoin('mcp_oauth_clients as c', 'c.client_id', 'g.client_id')
    .where({ 'g.tenant': tenant, 'g.user_id': userId })
    .whereNull('g.revoked_at')
    .select('g.grant_id as grantId', 'g.client_id as clientId', 'c.client_name as clientName', 'g.consented_at as consentedAt');
  return rows as Array<{ grantId: string; clientId: string; clientName: string | null; consentedAt: string }>;
}

/** The host to show for a client whose id is its metadata URL; the id itself when it is not a URL. */
export function clientHost(clientId: string): string {
  try {
    return new URL(clientId).host;
  } catch {
    return clientId;
  }
}

export interface TenantMcpConnection {
  grantId: string;
  ownerUserId: string;
  /** Null when the user no longer exists. */
  ownerName: string | null;
  ownerEmail: string | null;
  ownerInactive: boolean;
  clientId: string;
  clientName: string | null;
  clientHost: string;
  connectedAt: string;
  /**
   * When the client last renewed its sign-in. Approximate: access tokens live ten minutes, so the last
   * use can be that much later, and a client may renew without doing anything.
   */
  lastActiveAt: string | null;
}

/** Every active connection of the tenant, for its admins. Deactivated owners are included. */
export async function listTenantConnections(tenant: string): Promise<TenantMcpConnection[]> {
  const knex = await getConnection(null);
  const grants = await knex('mcp_oauth_grants as g')
    .leftJoin('mcp_oauth_clients as c', 'c.client_id', 'g.client_id')
    .where({ 'g.tenant': tenant })
    .whereNull('g.revoked_at')
    .orderBy('g.consented_at', 'desc')
    .select('g.grant_id', 'g.user_id', 'g.client_id', 'c.client_name', 'g.consented_at');
  if (grants.length === 0) return [];

  // The grant tables are coordinator-local and `users` is distributed, so the owners are a query of their own.
  const [renewals, users] = await Promise.all([
    knex('mcp_oauth_refresh_tokens')
      .where({ tenant })
      .whereIn('grant_id', grants.map((grant) => grant.grant_id))
      .groupBy('grant_id')
      .select('grant_id')
      .max('created_at as renewed_at'),
    tenantDb(await getConnection(tenant), tenant).table('users')
      .whereIn('user_id', [...new Set(grants.map((grant) => grant.user_id))])
      .select('user_id', 'first_name', 'last_name', 'username', 'email', 'is_inactive'),
  ]);
  const renewedAt = new Map<string, Date>(renewals.map((row: any) => [row.grant_id, row.renewed_at]));
  const owners = new Map<string, any>(users.map((row: any) => [row.user_id, row]));

  return grants.map((grant) => {
    const owner = owners.get(grant.user_id);
    return {
      grantId: grant.grant_id,
      ownerUserId: grant.user_id,
      ownerName: owner ? [owner.first_name, owner.last_name].filter(Boolean).join(' ') || owner.username : null,
      ownerEmail: owner?.email ?? null,
      ownerInactive: Boolean(owner?.is_inactive),
      clientId: grant.client_id,
      clientName: grant.client_name,
      clientHost: clientHost(grant.client_id),
      connectedAt: new Date(grant.consented_at).toISOString(),
      lastActiveAt: renewedAt.get(grant.grant_id)?.toISOString() ?? null,
    };
  });
}
