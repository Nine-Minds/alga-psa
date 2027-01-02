/**
 * Every way an MCP subscription's owner goes away removes the subscription and both stored secrets, on the
 * real schema and through the real entry points. Stand-ins: the secret store, the session behind `withAuth`
 * and the event transport, whose published events are handed to the real subscriber.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';

const state = vi.hoisted(() => {
  process.env.EDITION = 'ee';
  return { user: null as any, published: [] as any[] };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/core/secrets', async () => (await import('./helpers/secretStoreMock')).secretsModuleMock());
vi.mock('@alga-psa/event-bus/publishers', async () => ({
  ...(await import('./helpers/spMocks')).publishersMock(),
  publishNonCatalogWorkflowEvent: async (event: unknown) => { state.published.push(event); },
}));
const signedIn = vi.hoisted(() => ({
  withAuth: (action: any) => async (...args: unknown[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(state.user.tenant, () => action(state.user, { tenant: state.user.tenant }, ...args));
  },
  getSession: async () => ({ user: { id: state.user.user_id, tenant: state.user.tenant } }),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({ ...((await importOriginal()) as Record<string, unknown>), ...signedIn }));
vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({ ...((await importOriginal()) as Record<string, unknown>), ...signedIn }));
vi.mock('@alga-psa/auth/actions', () => ({ getUserRoles: async () => [{ role_name: 'Admin' }] }));

import { getUserWithRoles, tenantDb } from '@alga-psa/db';
import { deactivateUserWithDisposition } from '@alga-psa/users/actions';
import { adminDeactivateApiKey, deactivateApiKey } from 'server/src/lib/actions/apiKeyActions';
import { handleMcpSubscriptionOwnerUpdated } from 'server/src/lib/eventBus/subscribers/mcpSubscriptionLifecycleSubscriber';
import {
  cleanupExpiredWebhookSubscriptionsHandler,
  tenantsWithWebhookSubscriptions,
} from 'server/src/lib/jobs/handlers/cleanupExpiredWebhookSubscriptionsHandler';
import { webhookModel, type WebhookRecord } from 'server/src/lib/webhooks/webhookModel';
import { createAgent, deleteAgent, setAgentActive } from '../../lib/mcp/agents';
import {
  consumeAuthCode,
  isGrantActive,
  issueAuthCode,
  issueRefreshToken,
  revokeByRefreshToken,
  revokeGrant,
  rotateRefreshToken,
  upsertGrant,
} from '../../lib/mcp/oauth/grants';
import { resolveScimIdentity } from '../../lib/scim/adminActions';
import { ScimProvisioningService } from '../../lib/scim/service';
import {
  archiveOrDeleteServicePrincipal,
  revokeServicePrincipalKey,
  setServicePrincipalActive,
} from '../../lib/service-principals/service';
import { boot, createHuman, createPrincipal, harness, teardown } from './helpers/spHarness';
import {
  GONE,
  INTACT,
  insertSubscription,
  insertTenantWebhook,
  registerOAuthClient,
  remainsOf,
  useHarnessDatabase,
} from './helpers/mcpSubscriptions';

const DATABASE = 'mcp_event_subscription_lifecycle_test';
const scoped = () => tenantDb(harness().db, harness().tenant);

let adminId: string;
/** Rows no revocation in this file may touch. */
let tenantRow: WebhookRecord;
let bystander: WebhookRecord;

async function connect(userId?: string) {
  const { tenant } = harness();
  const ownerUserId = userId ?? await createHuman();
  const clientId = await registerOAuthClient();
  const grantId = await upsertGrant({ tenant, userId: ownerUserId, clientId });
  const row = await insertSubscription({ ownerKind: 'mcp_user', ownerUserId, ownerConnectionId: grantId });
  return { tenant, userId: ownerUserId, clientId, grantId, row };
}

async function insertApiKey(userId: string): Promise<string> {
  const [key] = await scoped().table('api_keys').insert({
    tenant: harness().tenant, user_id: userId, api_key: crypto.randomBytes(32).toString('hex'), description: 'mcp', active: true,
  }).returning('api_key_id');
  return key.api_key_id;
}

beforeAll(async () => {
  useHarnessDatabase(DATABASE);
  await boot(DATABASE);
  await scoped().table('tenants').update({ plan: 'pro', service_principal_limit: 100, licensed_user_count: 1000 });
  adminId = await createHuman();
  state.user = await getUserWithRoles(adminId, harness().tenant);
  tenantRow = await insertTenantWebhook(adminId);
  bystander = (await connect()).row;
}, 600_000);

afterAll(async () => {
  try {
    expect(await webhookModel.getById(tenantRow.webhookId, tenantRow.tenant)).not.toBeNull();
    expect(await remainsOf(bystander)).toEqual(INTACT);
  } finally {
    await teardown();
  }
});

beforeEach(() => {
  state.published = [];
});

describe('OAuth grants', () => {
  it('disconnecting a client', async () => {
    const { tenant, userId, grantId, row } = await connect();
    expect(await remainsOf(row)).toEqual(INTACT);
    await expect(revokeGrant({ tenant, userId, grantId })).resolves.toBe(1);
    expect(await remainsOf(row)).toEqual(GONE);
  });

  it('revoking by refresh token', async () => {
    const { tenant, grantId, row } = await connect();
    await revokeByRefreshToken(await issueRefreshToken(grantId, tenant));
    expect(await remainsOf(row)).toEqual(GONE);
  });

  it('replaying an authorization code', async () => {
    const { tenant, userId, clientId, grantId, row } = await connect();
    const verifier = 'v'.repeat(64);
    const redirectUri = 'https://client.example.org/callback';
    const code = await issueAuthCode({
      grantId, tenant, userId, clientId, redirectUri,
      codeChallenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    });
    const exchange = () => consumeAuthCode({ code, redirectUri, clientId, codeVerifier: verifier });
    await exchange();
    expect(await remainsOf(row)).toEqual(INTACT);
    await expect(exchange()).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(await remainsOf(row)).toEqual(GONE);
  });

  it('replaying a refresh token', async () => {
    const { tenant, grantId, row } = await connect();
    const token = await issueRefreshToken(grantId, tenant);
    await rotateRefreshToken(token);
    expect(await remainsOf(row)).toEqual(INTACT);
    await expect(rotateRefreshToken(token)).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(await isGrantActive(grantId)).toBe(false);
    expect(await remainsOf(row)).toEqual(GONE);
  });

  it('a revocation stands when the cleanup fails, and re-approving clears what was left', async () => {
    const { tenant, userId, clientId, grantId, row } = await connect();
    const remove = vi.spyOn(webhookModel, 'delete').mockRejectedValue(new Error('unavailable'));
    try {
      await expect(revokeGrant({ tenant, userId, grantId })).resolves.toBe(1);
      expect(await isGrantActive(grantId)).toBe(false);
      expect(await remainsOf(row)).toEqual(INTACT);
      // The grant id is reused, so it must not become active while the old row is still there.
      await expect(upsertGrant({ tenant, userId, clientId })).rejects.toThrow('unavailable');
      expect(await isGrantActive(grantId)).toBe(false);
    } finally {
      remove.mockRestore();
    }
    await expect(upsertGrant({ tenant, userId, clientId })).resolves.toBe(grantId);
    expect(await isGrantActive(grantId)).toBe(true);
    expect(await remainsOf(row)).toEqual(GONE);
  });

  it('approving a live connection again keeps its subscriptions', async () => {
    const { tenant, userId, clientId, row } = await connect();
    await upsertGrant({ tenant, userId, clientId });
    expect(await remainsOf(row)).toEqual(INTACT);
  });
});

describe('agents and service principals', () => {
  const agentSubscription = async () => {
    const { tenant, adminRoleId } = harness();
    const agent = await createAgent({ tenant, name: `agent ${crypto.randomUUID().slice(0, 8)}`, roleIds: [adminRoleId], createdBy: await createHuman() } as never);
    const row = await insertSubscription({
      ownerKind: 'mcp_agent', ownerUserId: agent.service_user_id!, ownerConnectionId: agent.agent_id,
    });
    return { tenant, agent, row };
  };

  it('deactivating an agent', async () => {
    const { tenant, agent, row } = await agentSubscription();
    await setAgentActive(tenant, agent.agent_id, false);
    expect(await remainsOf(row)).toEqual(GONE);
  });

  it('deleting an agent', async () => {
    const { tenant, agent, row } = await agentSubscription();
    await deleteAgent(tenant, agent.agent_id);
    expect(await remainsOf(row)).toEqual(GONE);
  });

  const principalSubscription = async () => {
    const principal = await createPrincipal();
    const row = await insertSubscription({
      ownerKind: 'mcp_api_key', ownerUserId: principal.userId, ownerConnectionId: principal.apiKeyId,
    });
    return { principal, row };
  };

  it('archiving a referenced principal', async () => {
    const { db, tenant, ticket } = harness();
    const { principal, row } = await principalSubscription();
    await scoped().table('tickets').insert({
      tenant, ticket_id: crypto.randomUUID(), ticket_number: `MCP-${principal.userId.slice(0, 8)}`, title: 'Raised by a principal',
      client_id: ticket.clientId, board_id: ticket.boardId, status_id: ticket.statusId, priority_id: ticket.priorityId,
      entered_by: principal.userId, entered_at: new Date(),
    });
    await expect(archiveOrDeleteServicePrincipal(db, tenant, principal.userId)).resolves.toBe('archived');
    expect(await remainsOf(row)).toEqual(GONE);
  });

  it('deleting an unreferenced principal, or deactivating one', async () => {
    const { db, tenant } = harness();
    const [deleted, deactivated] = [await principalSubscription(), await principalSubscription()];
    await expect(archiveOrDeleteServicePrincipal(db, tenant, deleted.principal.userId)).resolves.toBe('deleted');
    await setServicePrincipalActive(db, tenant, deactivated.principal.userId, false);
    expect(await remainsOf(deleted.row)).toEqual(GONE);
    expect(await remainsOf(deactivated.row)).toEqual(GONE);
  });

  it('revoking a principal key', async () => {
    const { db, tenant } = harness();
    const { principal, row } = await principalSubscription();
    await revokeServicePrincipalKey(db, tenant, principal.userId, principal.apiKeyId);
    expect(await remainsOf(row)).toEqual(GONE);
  });
});

describe('user API keys', () => {
  it('revoking one key keeps the subscriptions of the user\'s other key', async () => {
    const [mine, other] = [await insertApiKey(adminId), await insertApiKey(adminId)];
    const subscribe = (ownerConnectionId: string) =>
      insertSubscription({ ownerKind: 'mcp_api_key', ownerUserId: adminId, ownerConnectionId });
    const [row, otherRow] = [await subscribe(mine), await subscribe(other)];

    await expect(deactivateApiKey(mine)).resolves.toEqual({ deactivated: true });
    expect(await remainsOf(row)).toEqual(GONE);
    expect(await remainsOf(otherRow)).toEqual(INTACT);

    await expect(adminDeactivateApiKey(other)).resolves.toEqual({ deactivated: true });
    expect(await remainsOf(otherRow)).toEqual(GONE);
  });
});

describe('user deactivation', () => {
  it('from settings, through the USER_UPDATED subscriber', async () => {
    const { tenant, userId, row } = await connect();
    const asBusEvent = ({ eventType, payload, ctx }: any) => ({
      id: crypto.randomUUID(), eventType, timestamp: ctx.occurredAt,
      payload: { ...payload, tenantId: ctx.tenantId, occurredAt: ctx.occurredAt },
    });

    await handleMcpSubscriptionOwnerUpdated(asBusEvent({
      eventType: 'USER_UPDATED',
      payload: { userId, changedFields: ['is_inactive'] },
      ctx: { tenantId: tenant, occurredAt: new Date().toISOString() },
    }));
    expect(await remainsOf(row), 'an active user keeps the row').toEqual(INTACT);

    const result = await deactivateUserWithDisposition(userId, {
      tickets: { action: 'unassign' }, projectTasks: { action: 'unassign' },
    });
    expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    expect(state.published).toHaveLength(1);
    await handleMcpSubscriptionOwnerUpdated(asBusEvent(state.published[0]));
    expect(await remainsOf(row)).toEqual(GONE);
  });

  it('from the directory, by SCIM and by an administrator linking an inactive identity', async () => {
    const { db, tenant } = harness();
    const [patched, linked] = [await connect(), await connect()];
    const [connection] = await scoped().table('scim_connections').insert({
      tenant, enabled: true, current_token_generation: 1, current_token_hash: 'hash',
    }).returning('*');
    const linkId = crypto.randomUUID();
    await scoped().table('scim_user_links').insert({
      tenant, link_id: linkId, connection_id: connection.connection_id, user_id: patched.userId,
      external_id: crypto.randomUUID(), observed_user_name: 'patched@example.com', upstream_active: true, link_state: 'active',
    });
    await new ScimProvisioningService(db, connection, 'https://example.test/scim')
      .patchUser(linkId, [{ op: 'replace', path: 'active', value: false }]);
    expect(await remainsOf(patched.row)).toEqual(GONE);

    const [unresolved] = await scoped().table('scim_unresolved_identities').insert({
      tenant, connection_id: connection.connection_id, external_id: crypto.randomUUID(),
      observed_user_name: 'linked@example.com', observed_active: false, failure_reason: 'no_match',
    }).returning('unresolved_id');
    expect(await remainsOf(linked.row)).toEqual(INTACT);
    await resolveScimIdentity(unresolved.unresolved_id, linked.userId, true);
    expect(await remainsOf(linked.row)).toEqual(GONE);
  });
});

it('the daily sweep deletes expired rows and rows whose owner is inactive or gone, and nothing else', async () => {
  const { tenant } = harness();
  const [live, expired, inactive, gone] = [await connect(), await connect(), await connect(), await connect()];
  const scopedRow = (row: WebhookRecord) => scoped().table('webhooks').where({ webhook_id: row.webhookId });
  await scopedRow(expired.row).update({ expires_at: new Date(Date.now() - 1000) });
  await scoped().table('users').where({ user_id: inactive.userId }).update({ is_inactive: true });
  await scopedRow(gone.row).update({ owner_user_id: crypto.randomUUID() });

  await expect(cleanupExpiredWebhookSubscriptionsHandler({ tenantId: tenant })).resolves.toEqual({ expired: 1, orphaned: 2 });
  for (const { row } of [expired, inactive, gone]) expect(await remainsOf(row)).toEqual(GONE);
  expect(await remainsOf(live.row)).toEqual(INTACT);
  await expect(cleanupExpiredWebhookSubscriptionsHandler({ tenantId: tenant })).resolves.toEqual({ expired: 0, orphaned: 0 });
});

it('the sweep visits only tenants that hold a subscription', async () => {
  const other = crypto.randomUUID();
  await harness().db('tenants').insert({ tenant: other, client_name: 'Other MSP', email: 'other@example.com' });
  await webhookModel.insert({
    tenant: other, name: 'plain', url: 'https://other.example.org/hook', eventTypes: ['ticket.created'],
    signingSecret: 'secret', createdByUserId: crypto.randomUUID(),
  });
  await expect(tenantsWithWebhookSubscriptions(tenantDb(harness().db, '__sweep__'))).resolves.toEqual([{ tenant: harness().tenant }]);
});
