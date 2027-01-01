import crypto from 'node:crypto';
import type { Knex } from 'knex';
import { lockClientCache } from './clients';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { getConnection } from '@/lib/db/db';
import { deleteMcpWebhooksForOwner, deleteMcpWebhooksForOwnerOrThrow } from '@/lib/webhooks/ownerLifecycle';
import { AUTH_CODE_TTL_SECONDS, REFRESH_TOKEN_TTL_SECONDS } from './tokens';

/**
 * Grant lifecycle for the MCP Authorization Server: consent records (grants),
 * single-use authorization codes, and rotating refresh tokens. Access tokens are
 * stateless JWTs; the grant row is the revocation anchor the resource server
 * checks. All opaque secrets are stored hashed (sha256).
 */

export class OAuthGrantError extends Error {
  constructor(
    public readonly code: string, // OAuth error code (invalid_grant, ...)
    message: string,
  ) {
    super(message);
    this.name = 'OAuthGrantError';
  }
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function opaque(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** PKCE S256: base64url(sha256(verifier)) must equal the stored challenge. */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
  const a = Buffer.from(computed);
  const b = Buffer.from(challenge);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export interface GrantContext {
  grantId: string;
  tenant: string;
  userId: string;
  clientId: string;
  scope: string | null;
  resource: string | null;
}

/** Create or reuse the (tenant, user, client) consent grant; un-revoke on re-consent. */
export async function upsertGrant(params: {
  tenant: string;
  userId: string;
  clientId: string;
  scope?: string | null;
  resource?: string | null;
}): Promise<string> {
  const knex = await getConnection(null);
  const identity = { tenant: params.tenant, user_id: params.userId, client_id: params.clientId };
  let cleanedRevocation: number | undefined;

  for (;;) {
    const decision = await knex.transaction(async (trx) => {
      await lockClientCache(trx);
      const client = await trx('mcp_oauth_clients').where({ client_id: params.clientId }).first('client_id');
      if (!client) throw new OAuthGrantError('invalid_client', 'Client metadata expired. Restart authorization.');

      const existing = await trx('mcp_oauth_grants').where(identity).forUpdate().first();
      if (existing) {
        // Re-consent reuses the ID. Remove old subscriptions before reactivation,
        // outside the transaction so cleanup can acquire its own connection.
        if (existing.revoked_at) {
          const revokedAt = new Date(existing.revoked_at).getTime();
          if (revokedAt !== cleanedRevocation) {
            return { kind: 'cleanup', grantId: existing.grant_id as string, revokedAt } as const;
          }
        }
        await trx('mcp_oauth_grants').where(identity).update({
          revoked_at: null,
          scope: params.scope ?? existing.scope,
          resource: params.resource ?? existing.resource,
          consented_at: trx.fn.now(),
        });
        return { kind: 'active', grantId: existing.grant_id as string } as const;
      }
      const [row] = await trx('mcp_oauth_grants')
        .insert({ ...identity, scope: params.scope ?? null, resource: params.resource ?? null })
        .returning<{ grant_id: string }[]>('grant_id');
      return { kind: 'active', grantId: row.grant_id } as const;
    }, { isolationLevel: 'read committed' });
    if (decision.kind === 'active') return decision.grantId;
    await deleteMcpWebhooksForOwnerOrThrow(params.tenant, { ownerKind: 'mcp_user', connectionId: decision.grantId });
    cleanedRevocation = decision.revokedAt;
  }
}

/** Whether a grant exists and is not revoked (resource-server revocation check). */
export async function isGrantActive(grantId: string): Promise<boolean> {
  const knex = await getConnection(null);
  const row = await knex('mcp_oauth_grants').where({ grant_id: grantId }).first();
  return Boolean(row && !row.revoked_at);
}

/** Whether this user's grant exists and is not revoked. */
export async function isUserGrantActive(params: { tenant: string; userId: string; grantId: string }): Promise<boolean> {
  const knex = await getConnection(null);
  const row = await knex('mcp_oauth_grants')
    .where({ tenant: params.tenant, user_id: params.userId, grant_id: params.grantId })
    .whereNull('revoked_at')
    .first('grant_id');
  return Boolean(row);
}

/** Whether the user has an active consent grant for this client (skip re-consent). */
export async function hasActiveConsent(tenant: string, userId: string, clientId: string): Promise<boolean> {
  const knex = await getConnection(null);
  const row = await knex('mcp_oauth_grants')
    .where({ tenant, user_id: userId, client_id: clientId })
    .whereNull('revoked_at')
    .first();
  return Boolean(row);
}

/** Issue a single-use authorization code bound to the grant + PKCE challenge. */
export async function issueAuthCode(params: {
  grantId: string;
  tenant: string;
  userId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource?: string | null;
  scope?: string | null;
}): Promise<string> {
  const knex = await getConnection(null);
  const code = opaque();
  await knex('mcp_oauth_auth_codes').insert({
    code_hash: sha256(code),
    grant_id: params.grantId,
    tenant: params.tenant,
    user_id: params.userId,
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    code_challenge: params.codeChallenge,
    resource: params.resource ?? null,
    scope: params.scope ?? null,
    expires_at: knex.raw(`now() + (? * interval '1 second')`, [AUTH_CODE_TTL_SECONDS]),
  });
  return code;
}

/** Exchange + invalidate an authorization code (single-use, PKCE-verified). */
export async function consumeAuthCode(params: {
  code: string;
  redirectUri: string;
  clientId: string;
  codeVerifier: string;
}): Promise<GrantContext> {
  const knex = await getConnection(null);
  const codeHash = sha256(params.code);
  const row = await knex('mcp_oauth_auth_codes').where({ code_hash: codeHash }).first();
  if (!row) throw new OAuthGrantError('invalid_grant', 'Unknown authorization code.');

  // Replay of a consumed code → revoke the grant defensively.
  if (row.consumed_at) {
    await revokeGrantById(knex, row.tenant, row.grant_id);
    throw new OAuthGrantError('invalid_grant', 'Authorization code already used.');
  }
  if (new Date(row.expires_at).getTime() < Date.now()) {
    throw new OAuthGrantError('invalid_grant', 'Authorization code expired.');
  }
  if (row.client_id !== params.clientId) {
    throw new OAuthGrantError('invalid_grant', 'Authorization code was issued to a different client.');
  }
  if (row.redirect_uri !== params.redirectUri) {
    throw new OAuthGrantError('invalid_grant', 'redirect_uri mismatch.');
  }
  if (!verifyPkceS256(params.codeVerifier, row.code_challenge)) {
    throw new OAuthGrantError('invalid_grant', 'PKCE verification failed.');
  }
  await knex('mcp_oauth_auth_codes').where({ code_hash: codeHash }).update({ consumed_at: knex.fn.now() });

  return {
    grantId: row.grant_id,
    tenant: row.tenant,
    userId: row.user_id,
    clientId: row.client_id,
    scope: row.scope,
    resource: row.resource,
  };
}

export async function issueRefreshToken(grantId: string, tenant: string): Promise<string> {
  const knex = await getConnection(null);
  const token = opaque();
  await knex('mcp_oauth_refresh_tokens').insert({
    token_hash: sha256(token),
    grant_id: grantId,
    tenant,
    expires_at: knex.raw(`now() + (? * interval '1 second')`, [REFRESH_TOKEN_TTL_SECONDS]),
  });
  return token;
}

/** Rotate a refresh token; reuse of a consumed token revokes the grant (replay). */
export async function rotateRefreshToken(refreshToken: string): Promise<{ grant: GrantContext; refreshToken: string }> {
  const knex = await getConnection(null);
  const tokenHash = sha256(refreshToken);
  const outcome = await knex.transaction(async (trx) => {
    const row = await trx('mcp_oauth_refresh_tokens')
      .where({ token_hash: tokenHash })
      .forUpdate()
      .first();
    if (!row) throw new OAuthGrantError('invalid_grant', 'Unknown refresh token.');
    if (row.consumed_at) {
      await revokeGrantRows(trx, row.tenant, row.grant_id);
      return { kind: 'replay' as const, tenant: row.tenant, grantId: row.grant_id };
    }
    if (new Date(row.expires_at).getTime() < Date.now()) {
      throw new OAuthGrantError('invalid_grant', 'Refresh token expired.');
    }
    const grant = await trx('mcp_oauth_grants').where({ grant_id: row.grant_id }).first();
    if (!grant || grant.revoked_at) {
      throw new OAuthGrantError('invalid_grant', 'Grant is no longer active.');
    }

    const next = opaque();
    const claimed = await trx('mcp_oauth_refresh_tokens')
      .where({ token_hash: tokenHash })
      .whereNull('consumed_at')
      .update({ consumed_at: trx.fn.now(), rotated_to: sha256(next) });
    if (claimed !== 1) {
      await revokeGrantRows(trx, row.tenant, row.grant_id);
      return { kind: 'replay' as const, tenant: row.tenant, grantId: row.grant_id };
    }

    await trx('mcp_oauth_refresh_tokens').insert({
      token_hash: sha256(next),
      grant_id: row.grant_id,
      tenant: row.tenant,
      expires_at: trx.raw(`now() + (? * interval '1 second')`, [REFRESH_TOKEN_TTL_SECONDS]),
    });

    return {
      kind: 'rotated' as const,
      grant: {
        grantId: grant.grant_id,
        tenant: grant.tenant,
        userId: grant.user_id,
        clientId: grant.client_id,
        scope: grant.scope,
        resource: grant.resource,
      },
      refreshToken: next,
    };
  });

  // Throw only after the transaction commits; a replay revocation must survive
  // the OAuth error returned to the caller.
  if (outcome.kind === 'replay') {
    await deleteMcpWebhooksForOwner(outcome.tenant, { ownerKind: 'mcp_user', connectionId: outcome.grantId });
    throw new OAuthGrantError('invalid_grant', 'Refresh token already used (replay) — grant revoked.');
  }
  return { grant: outcome.grant, refreshToken: outcome.refreshToken };
}

async function revokeGrantRows(conn: Knex | Knex.Transaction, tenant: string, grantId: string): Promise<void> {
  await conn('mcp_oauth_grants').where({ tenant, grant_id: grantId }).update({ revoked_at: conn.fn.now() });
  await conn('mcp_oauth_refresh_tokens').where({ tenant, grant_id: grantId }).del();
  await conn('mcp_oauth_auth_codes').where({ tenant, grant_id: grantId }).whereNull('consumed_at').del();
}

/**
 * Revokes a grant, then deletes its event subscriptions. The grant tables are coordinator-local and
 * `webhooks` is distributed, so one transaction cannot cover both: inside a transaction use
 * `revokeGrantRows` and clean up after the commit. Returns the number of deleted subscriptions.
 */
async function revokeGrantById(knex: Knex, tenant: string, grantId: string): Promise<number> {
  await revokeGrantRows(knex, tenant, grantId);
  return deleteMcpWebhooksForOwner(tenant, { ownerKind: 'mcp_user', connectionId: grantId });
}

/** RFC 7009: revoke the grant behind a presented refresh token (idempotent). */
export async function revokeByRefreshToken(refreshToken: string): Promise<void> {
  const knex = await getConnection(null);
  const row = await knex('mcp_oauth_refresh_tokens').where({ token_hash: sha256(refreshToken) }).first();
  if (row) await revokeGrantById(knex, row.tenant, row.grant_id);
}

/** Revoke a grant the caller owns (RFC 7009 / disconnect). Tenant+user scoped. */
export async function revokeGrant(params: { tenant: string; userId: string; grantId?: string; clientId?: string }): Promise<number> {
  const knex = await getConnection(null);
  const q = knex('mcp_oauth_grants').where({ tenant: params.tenant, user_id: params.userId });
  if (params.grantId) q.andWhere({ grant_id: params.grantId });
  if (params.clientId) q.andWhere({ client_id: params.clientId });
  const grants = await q.select('grant_id');
  for (const g of grants) await revokeGrantById(knex, params.tenant, g.grant_id);
  return grants.length;
}

/**
 * An admin's disconnect of any connection of the tenant. False when the tenant has no such active grant.
 * The caller checks that the actor is an admin.
 */
export async function adminRevokeGrant(params: { tenant: string; grantId: string; actorUserId: string }): Promise<boolean> {
  const { tenant, grantId, actorUserId } = params;
  const knex = await getConnection(null);
  const grant = await knex('mcp_oauth_grants as g')
    .leftJoin('mcp_oauth_clients as c', 'c.client_id', 'g.client_id')
    .where({ 'g.tenant': tenant, 'g.grant_id': grantId })
    .whereNull('g.revoked_at')
    .first('g.user_id', 'g.client_id', 'c.client_name');
  if (!grant) return false;

  const deletedSubscriptions = await revokeGrantById(knex, tenant, grantId);

  // `audit_logs` is distributed as well, so the entry follows the revocation instead of sharing its transaction.
  try {
    await tenantDb(await getConnection(tenant), tenant).table('audit_logs').insert({
      tenant,
      audit_id: crypto.randomUUID(),
      user_id: actorUserId,
      operation: 'mcp_connection.admin_revoked',
      table_name: 'mcp_oauth_grants',
      record_id: grantId,
      changed_data: JSON.stringify({ revoked: true }),
      details: JSON.stringify({
        owner_user_id: grant.user_id,
        client_id: grant.client_id,
        client_name: grant.client_name,
        deleted_subscriptions: deletedSubscriptions,
      }),
      timestamp: new Date(),
    });
  } catch (error) {
    // The connection is already cut, so the admin must not be told that it failed.
    logger.error('[McpOAuth] Could not write the audit entry of an admin disconnect', {
      tenant,
      grantId,
      actorUserId,
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
    });
  }
  return true;
}
