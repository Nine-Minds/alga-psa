/** Fixtures for MCP event subscriptions on the real `webhooks` table. */
import crypto from 'node:crypto';
import { tenantDb } from '@alga-psa/db';
import {
  buildWebhookSigningSecretName,
  webhookModel,
  type InsertWebhookInput,
  type WebhookRecord,
} from 'server/src/lib/webhooks/webhookModel';
import { secrets } from './secretStoreMock';
import { harness } from './spHarness';

const HOUR = 3_600_000;
const SECRET = `whsec_${Buffer.alloc(32, 1).toString('base64')}`;

/** Sends the application's own connection pools to the harness database. Call before `boot`. */
export function useHarnessDatabase(databaseName: string): void {
  process.env.DB_NAME_SERVER = databaseName;
}

/** Stores the client metadata a consent needs, without fetching it. Returns the client id. */
export async function registerOAuthClient(clientId: string = crypto.randomUUID(), clientName: string | null = null): Promise<string> {
  await harness().db('mcp_oauth_clients').insert({ client_id: clientId, client_name: clientName });
  return clientId;
}

export interface SubscriptionOwner {
  ownerKind: 'mcp_user' | 'mcp_agent' | 'mcp_api_key';
  ownerUserId: string;
  ownerConnectionId: string;
}

/** An MCP subscription with both a current and a rotated-out signing secret. */
export async function insertSubscription(
  owner: SubscriptionOwner,
  over: Partial<InsertWebhookInput> = {},
): Promise<WebhookRecord> {
  const row = await webhookModel.insert({
    tenant: harness().tenant,
    name: 'mcp subscription',
    url: 'https://client.example.org/callback',
    eventTypes: ['ticket.created', 'ticket.updated', 'ticket.comment.added'],
    signingSecret: SECRET,
    createdByUserId: owner.ownerUserId,
    deliveryProfile: 'mcp_events',
    payloadMode: 'ids_only',
    subscriptionKey: crypto.randomUUID(),
    subscriptionMeta: { event_name: 'ticket_created', dialect: 'spec' },
    expiresAt: new Date(Date.now() + HOUR),
    ...owner,
    ...over,
  });
  secrets.set(previousSecretKey(row), SECRET);
  return row;
}

export async function insertTenantWebhook(createdByUserId: string): Promise<WebhookRecord> {
  return webhookModel.insert({
    tenant: harness().tenant,
    name: 'tenant webhook',
    url: 'https://customer.example.org/hook',
    eventTypes: ['ticket.created'],
    signingSecret: 'tenant-secret',
    createdByUserId,
  });
}

const secretKey = (row: WebhookRecord) => `${row.tenant}/${buildWebhookSigningSecretName(row.webhookId)}`;
const previousSecretKey = (row: WebhookRecord) => `${secretKey(row)}_previous`;

/** What is left of a subscription: its row and its two stored secrets. */
export async function remainsOf(row: WebhookRecord): Promise<{ row: boolean; secret: boolean; previousSecret: boolean }> {
  return {
    row: (await webhookModel.getById(row.webhookId, row.tenant)) !== null,
    secret: secrets.has(secretKey(row)),
    previousSecret: secrets.has(previousSecretKey(row)),
  };
}

export const GONE = { row: false, secret: false, previousSecret: false };
export const INTACT = { row: true, secret: true, previousSecret: true };

export async function insertBoard(): Promise<string> {
  const { db, tenant } = harness();
  const boardId = crypto.randomUUID();
  await tenantDb(db, tenant).table('boards').insert({
    tenant, board_id: boardId, board_name: `MCP events ${boardId.slice(0, 8)}`, is_default: false, is_inactive: false, display_order: 999,
  });
  return boardId;
}
