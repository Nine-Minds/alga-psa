import { tenantDb } from '@alga-psa/db';
import { getConnection } from '@/lib/db/db';
import type { WebhookRecord } from '@/lib/webhooks/webhookModel';

export interface McpSubscriptionOwnerNames {
  ownerName: string | null;
  /** The OAuth client or the API key description; an agent is its own connection. */
  connectionName: string | null;
}

type OwnedRow = Pick<WebhookRecord, 'webhookId' | 'ownerKind' | 'ownerUserId' | 'ownerConnectionId'>;

const uniqueIds = (values: Array<string | null | undefined>): string[] =>
  [...new Set(values.filter((value): value is string => Boolean(value)))];

function hostOf(clientId: string): string {
  try {
    return new URL(clientId).host;
  } catch {
    return clientId;
  }
}

/** Display names per webhook id, for people who look at subscriptions. Rows of the tenant itself are left out. */
export async function describeMcpSubscriptionOwners(
  tenant: string,
  rows: OwnedRow[],
): Promise<Record<string, McpSubscriptionOwnerNames>> {
  const owned = rows.filter((row) => (row.ownerKind ?? 'tenant') !== 'tenant');
  if (owned.length === 0) return {};

  const knex = await getConnection(tenant);
  const db = tenantDb(knex, tenant);
  const connectionIds = (kind: OwnedRow['ownerKind']) =>
    uniqueIds(owned.filter((row) => row.ownerKind === kind).map((row) => row.ownerConnectionId));

  const [users, agents, keys, grants] = await Promise.all([
    db.table('users')
      .whereIn('user_id', uniqueIds(owned.map((row) => row.ownerUserId)))
      .select('user_id', 'first_name', 'last_name', 'username'),
    db.table('agents').whereIn('agent_id', connectionIds('mcp_agent')).select('agent_id', 'name'),
    db.table('api_keys').whereIn('api_key_id', connectionIds('mcp_api_key')).select('api_key_id', 'description'),
    knex('mcp_oauth_grants')
      .where({ tenant })
      .whereIn('grant_id', connectionIds('mcp_user'))
      .select('grant_id', 'client_id'),
  ]);
  // Client metadata is shared by all tenants, so it has no tenant column.
  const clients = await knex('mcp_oauth_clients')
    .whereIn('client_id', uniqueIds(grants.map((grant: any) => grant.client_id)))
    .select('client_id', 'client_name');

  const clientNames = new Map<string, string | null>(clients.map((row: any) => [row.client_id, row.client_name]));
  const userNames = new Map<string, string>(users.map((row: any) => [
    row.user_id,
    [row.first_name, row.last_name].filter(Boolean).join(' ') || row.username,
  ]));
  const agentNames = new Map<string, string>(agents.map((row: any) => [row.agent_id, row.name]));
  const connectionNames = new Map<string, string | null>([
    ...keys.map((row: any) => [row.api_key_id, row.description] as const),
    ...grants.map((row: any) => [row.grant_id, clientNames.get(row.client_id) || hostOf(row.client_id)] as const),
  ]);

  return Object.fromEntries(owned.map((row) => {
    const connectionId = row.ownerConnectionId ?? '';
    const userName = userNames.get(row.ownerUserId ?? '') ?? null;
    return [row.webhookId, {
      ownerName: row.ownerKind === 'mcp_agent' ? agentNames.get(connectionId) ?? userName : userName,
      connectionName: connectionNames.get(connectionId) ?? null,
    }];
  }));
}
