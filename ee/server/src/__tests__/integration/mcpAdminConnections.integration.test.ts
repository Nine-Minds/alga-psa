/**
 * Admins list and cut the MCP connections of everyone in their tenant, on the real schema and through the
 * real server actions. Stand-ins: the secret store, and the session behind `withAuth` and `getUserRoles`;
 * the roles themselves are read from the database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';

const state = vi.hoisted(() => {
  process.env.EDITION = 'ee';
  return { userId: '' };
});

vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/core/secrets', async () => (await import('./helpers/secretStoreMock')).secretsModuleMock());
vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  withAuth: (action: any) => async (...args: unknown[]) => {
    const { tenant } = harness();
    const user = await tenantDb(harness().db, tenant).table('users').where({ user_id: state.userId }).first();
    return action(user, { tenant }, ...args);
  },
}));
vi.mock('@alga-psa/auth/actions', () => ({
  getUserRoles: async (userId: string) => {
    const db = tenantDb(harness().db, harness().tenant);
    const roleIds = await db.table('user_roles').where({ user_id: userId }).pluck('role_id');
    return db.table('roles').whereIn('role_id', roleIds);
  },
}));

import { tenantDb } from '@alga-psa/db';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  adminDisconnectMcpConnection,
  adminListMcpConnections,
  type AdminMcpConnection,
} from 'server/src/lib/actions/mcpConnectionActions';
import type { WebhookRecord } from 'server/src/lib/webhooks/webhookModel';
import {
  isGrantActive,
  issueAuthCode,
  issueRefreshToken,
  revokeGrant,
  rotateRefreshToken,
  upsertGrant,
} from '../../lib/mcp/oauth/grants';
import { GONE, INTACT, insertSubscription, remainsOf, useHarnessDatabase } from './helpers/mcpSubscriptions';
import { boot, createHuman, harness, sha256, teardown } from './helpers/spHarness';

const DATABASE = 'mcp_admin_connections_test';
const scoped = () => tenantDb(harness().db, harness().tenant);
const rowsOf = (table: string, grantId: string) => harness().db(table).where({ grant_id: grantId });
const audits = () => scoped().table('audit_logs').where({ operation: 'mcp_connection.admin_revoked' });

let adminId: string;

interface Connected {
  userId: string;
  clientId: string;
  grantId: string;
  token: string;
  subscription: WebhookRecord;
}

/** A person with a connected app: a grant, a refresh token, an unused code and an event subscription. */
async function connect(over: { userId?: string; clientName?: string } = {}): Promise<Connected> {
  const { db, tenant } = harness();
  const userId = over.userId ?? await createHuman();
  const clientId = `https://${crypto.randomUUID()}.example.org/client.json`;
  if (over.clientName) {
    await db('mcp_oauth_clients').insert({ client_id: clientId, client_name: over.clientName, redirect_uris: '[]', source: 'cimd' });
  }
  const grantId = await upsertGrant({ tenant, userId, clientId });
  const token = await issueRefreshToken(grantId, tenant);
  await issueAuthCode({ grantId, tenant, userId, clientId, redirectUri: 'https://client.example.org/cb', codeChallenge: 'challenge' });
  const subscription = await insertSubscription({ ownerKind: 'mcp_user', ownerUserId: userId, ownerConnectionId: grantId });
  return { userId, clientId, grantId, token, subscription };
}

async function listAsAdmin(): Promise<Map<string, AdminMcpConnection>> {
  state.userId = adminId;
  const result = await adminListMcpConnections();
  if (!Array.isArray(result)) throw new Error(JSON.stringify(result));
  return new Map(result.map((connection) => [connection.grantId, connection]));
}

beforeAll(async () => {
  useHarnessDatabase(DATABASE);
  await boot(DATABASE);
  adminId = await createHuman();
}, 600_000);

afterAll(teardown);

beforeEach(async () => {
  state.userId = adminId;
  await audits().del();
});

describe('who may use it', () => {
  const refused = async (connection: Connected) => {
    expect(isActionPermissionError(await adminListMcpConnections())).toBe(true);
    expect(isActionPermissionError(await adminDisconnectMcpConnection(connection.grantId))).toBe(true);
    expect(await isGrantActive(connection.grantId)).toBe(true);
    expect(await remainsOf(connection.subscription)).toEqual(INTACT);
    expect(await audits()).toEqual([]);
  };

  it('refuses an internal user without the Admin role, also for their own connection', async () => {
    state.userId = await createHuman(harness().emptyRoleId);
    await refused(await connect({ userId: state.userId }));
  });

  it('refuses a client-portal user who holds a role named Admin', async () => {
    const { tenant, adminRoleId } = harness();
    state.userId = await createHuman(undefined, 'client');
    await scoped().table('user_roles').insert({ tenant, user_id: state.userId, role_id: adminRoleId });
    await refused(await connect());
  });
});

describe('the list', () => {
  it('shows the active connections of several owners, deactivated ones included', async () => {
    const ada = await connect({ clientName: 'Claude' });
    const second = await connect({ userId: ada.userId });
    const left = await connect({ clientName: 'Cursor' });
    const revoked = await connect();
    await scoped().table('users').where({ user_id: ada.userId }).update({ first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com' });
    await scoped().table('users').where({ user_id: left.userId }).update({ first_name: null, last_name: null, is_inactive: true });
    await revokeGrant({ tenant: harness().tenant, userId: revoked.userId, grantId: revoked.grantId });

    const list = await listAsAdmin();
    expect(list.get(ada.grantId)).toMatchObject({
      ownerUserId: ada.userId,
      ownerName: 'Ada Lovelace',
      ownerEmail: 'ada@example.com',
      ownerInactive: false,
      clientName: 'Claude',
      clientHost: new URL(ada.clientId).host,
    });
    expect(Date.now() - Date.parse(list.get(ada.grantId)!.connectedAt)).toBeLessThan(600_000);
    expect(list.get(second.grantId)).toMatchObject({ ownerName: 'Ada Lovelace', clientName: null });
    expect(list.get(left.grantId)).toMatchObject({
      ownerName: `h-${left.userId.slice(0, 8)}`, // no name on record, so the user name
      ownerInactive: true,
      clientName: 'Cursor',
    });
    expect(list.has(revoked.grantId)).toBe(false);
  });

  it('lists a connection whose owner no longer exists', async () => {
    const orphan = await upsertGrant({ tenant: harness().tenant, userId: crypto.randomUUID(), clientId: 'not-a-url' });
    expect((await listAsAdmin()).get(orphan)).toMatchObject({ ownerName: null, ownerEmail: null, clientHost: 'not-a-url' });
  });

  it('takes the last activity from the newest renewal, and has none before the first token', async () => {
    const connection = await connect();
    const longAgo = new Date('2026-01-02T03:04:05.000Z');
    await rowsOf('mcp_oauth_refresh_tokens', connection.grantId).update({ created_at: longAgo });
    expect((await listAsAdmin()).get(connection.grantId)!.lastActiveAt).toBe(longAgo.toISOString());

    await rotateRefreshToken(connection.token);
    const renewed = (await listAsAdmin()).get(connection.grantId)!.lastActiveAt!;
    expect(Date.now() - Date.parse(renewed)).toBeLessThan(600_000);

    await rowsOf('mcp_oauth_refresh_tokens', connection.grantId).del();
    expect((await listAsAdmin()).get(connection.grantId)!.lastActiveAt).toBeNull();
  });
});

describe('a connection of another tenant', () => {
  it('is neither listed nor revocable', async () => {
    const other = crypto.randomUUID();
    await harness().db('tenants').insert({ tenant: other, client_name: 'Other MSP', email: 'other@example.com' });
    const grantId = await upsertGrant({ tenant: other, userId: crypto.randomUUID(), clientId: 'https://other.example.org/client.json' });
    await issueRefreshToken(grantId, other);

    expect((await listAsAdmin()).has(grantId)).toBe(false);
    expect(isActionMessageError(await adminDisconnectMcpConnection(grantId))).toBe(true);
    expect(await isGrantActive(grantId)).toBe(true);
    expect(await rowsOf('mcp_oauth_refresh_tokens', grantId)).toHaveLength(1);
    expect(await harness().db('audit_logs').where({ record_id: grantId })).toEqual([]);
  });
});

describe('a disconnect', () => {
  it('ends the access of that connection only, and is audited without secrets', async () => {
    const [target, bystander] = [await connect({ clientName: 'Claude' }), await connect()];

    await expect(adminDisconnectMcpConnection(target.grantId)).resolves.toEqual({ disconnected: true });

    expect(await isGrantActive(target.grantId)).toBe(false);
    await expect(rotateRefreshToken(target.token)).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(await rowsOf('mcp_oauth_refresh_tokens', target.grantId)).toEqual([]);
    expect(await rowsOf('mcp_oauth_auth_codes', target.grantId)).toEqual([]);
    expect(await remainsOf(target.subscription)).toEqual(GONE);
    expect((await listAsAdmin()).has(target.grantId)).toBe(false);

    expect(await isGrantActive(bystander.grantId)).toBe(true);
    expect(await rowsOf('mcp_oauth_refresh_tokens', bystander.grantId)).toHaveLength(1);
    expect(await remainsOf(bystander.subscription)).toEqual(INTACT);

    const entries = await audits();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      user_id: adminId,
      table_name: 'mcp_oauth_grants',
      record_id: target.grantId,
      details: { owner_user_id: target.userId, client_id: target.clientId, client_name: 'Claude', deleted_subscriptions: 1 },
    });
    const text = JSON.stringify(entries[0]);
    expect(text).not.toContain(target.token);
    expect(text).not.toContain(sha256(target.token));
  });

  it('is audited for the admin\'s own app as well', async () => {
    const own = await connect({ userId: adminId });
    await expect(adminDisconnectMcpConnection(own.grantId)).resolves.toEqual({ disconnected: true });
    expect(await audits()).toMatchObject([{ user_id: adminId, record_id: own.grantId, details: { owner_user_id: adminId } }]);
  });

  it('finds nothing for a malformed id or one that is already disconnected', async () => {
    const { grantId } = await connect();
    await adminDisconnectMcpConnection(grantId);
    for (const id of [grantId, 'not-a-uuid']) {
      expect(isActionMessageError(await adminDisconnectMcpConnection(id)), id).toBe(true);
    }
    expect(await audits()).toHaveLength(1);
  });
});
