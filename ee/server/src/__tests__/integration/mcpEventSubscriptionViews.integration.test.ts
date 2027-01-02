/** The names an admin sees next to MCP event subscriptions, resolved from the real identity tables. */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';

vi.hoisted(() => { process.env.EDITION = 'ee'; });
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/core/secrets', async () => (await import('./helpers/secretStoreMock')).secretsModuleMock());

import { tenantDb } from '@alga-psa/db';
import type { WebhookRecord } from 'server/src/lib/webhooks/webhookModel';
import { createAgent } from '../../lib/mcp/agents';
import { describeMcpSubscriptionOwners } from '../../lib/mcp/events/owners';
import { upsertGrant } from '../../lib/mcp/oauth/grants';
import { insertSubscription, useHarnessDatabase } from './helpers/mcpSubscriptions';
import { boot, createHuman, createPrincipal, harness, teardown } from './helpers/spHarness';

const DATABASE = 'mcp_event_subscription_views_test';

const nameOf = async (userId: string) => {
  const user = await tenantDb(harness().db, harness().tenant).table('users').where({ user_id: userId }).first();
  return [user.first_name, user.last_name].filter(Boolean).join(' ');
};

let rows: WebhookRecord[];
let expected: Record<string, { ownerName: string; connectionName: string | null }>;

beforeAll(async () => {
  useHarnessDatabase(DATABASE);
  await boot(DATABASE);
  const { db, tenant, adminRoleId } = harness();
  await tenantDb(db, tenant).table('tenants').update({ plan: 'pro', service_principal_limit: 1000, licensed_user_count: 1000 });

  const human = await createHuman();
  const [named, unnamed] = ['https://named.example.org/client.json', 'https://unnamed.example.org/client.json'];
  await db('mcp_oauth_clients').insert({
    client_id: named, client_name: 'Claude', redirect_uris: JSON.stringify([]), source: 'cimd', metadata: '{}',
  });
  const oauth = async (clientId: string) => insertSubscription({
    ownerKind: 'mcp_user',
    ownerUserId: human,
    ownerConnectionId: await upsertGrant({ tenant, userId: human, clientId }),
  });
  const agent = await createAgent({ tenant, name: 'Inbox triage', roleIds: [adminRoleId], createdBy: await createHuman() });
  const principal = await createPrincipal();
  await tenantDb(db, tenant).table('api_keys').where({ api_key_id: principal.apiKeyId }).update({ description: 'Nightly sync' });

  const byNamed = await oauth(named);
  const byUnnamed = await oauth(unnamed);
  const byAgent = await insertSubscription({
    ownerKind: 'mcp_agent', ownerUserId: agent.service_user_id!, ownerConnectionId: agent.agent_id,
  });
  const byKey = await insertSubscription({
    ownerKind: 'mcp_api_key', ownerUserId: principal.userId, ownerConnectionId: principal.apiKeyId,
  });
  rows = [byNamed, byUnnamed, byAgent, byKey];
  expected = {
    [byNamed.webhookId]: { ownerName: await nameOf(human), connectionName: 'Claude' },
    [byUnnamed.webhookId]: { ownerName: await nameOf(human), connectionName: 'unnamed.example.org' },
    [byAgent.webhookId]: { ownerName: 'Inbox triage', connectionName: null },
    [byKey.webhookId]: { ownerName: await nameOf(principal.userId), connectionName: 'Nightly sync' },
  };
}, 600_000);
afterAll(teardown);

it('names the owner and the connection of every kind', async () => {
  expect(await describeMcpSubscriptionOwners(harness().tenant, rows)).toEqual(expected);
});

it('leaves tenant webhooks out', async () => {
  expect(await describeMcpSubscriptionOwners(harness().tenant, [{ ...rows[0], ownerKind: 'tenant' }])).toEqual({});
});

it('resolves nothing through another tenant', async () => {
  const names = await describeMcpSubscriptionOwners(crypto.randomUUID(), rows);
  expect(Object.keys(names)).toHaveLength(rows.length);
  for (const name of Object.values(names)) expect(name).toEqual({ ownerName: null, connectionName: null });
});
