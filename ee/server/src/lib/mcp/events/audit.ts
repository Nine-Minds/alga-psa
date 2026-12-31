import crypto from 'node:crypto';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { getConnection } from '@/lib/db/db';
import { writeAgentAudit } from '../agentAudit';
import type { McpEventsOwner } from './owner';

export interface SubscriptionAuditEntry {
  operation: 'subscribe' | 'renew' | 'unsubscribe';
  /** A registered event name, or null: an unknown one is client text. */
  eventName: string | null;
  webhookId: string | null;
  decision: 'allow' | 'deny' | 'error';
  errorCode: number | null;
}

/** Best effort, like the agent audit. Never pass it the URL, the secret or the arguments. */
export async function auditSubscriptionCall(owner: McpEventsOwner, entry: SubscriptionAuditEntry): Promise<void> {
  try {
    await tenantDb(await getConnection(owner.tenant), owner.tenant).table('audit_logs').insert({
      tenant: owner.tenant,
      audit_id: crypto.randomUUID(),
      user_id: owner.ownerUserId,
      operation: `mcp_events.${entry.operation}`,
      table_name: 'webhooks',
      record_id: entry.webhookId ?? '',
      changed_data: JSON.stringify({}),
      details: JSON.stringify({
        owner_kind: owner.ownerKind,
        connection_id: owner.ownerConnectionId,
        event_name: entry.eventName,
        decision: entry.decision,
        error_code: entry.errorCode,
      }),
      timestamp: new Date(),
    });
  } catch (error) {
    logger.error('[McpEvents] Failed to write audit record', {
      tenant: owner.tenant,
      operation: entry.operation,
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
    });
  }

  if (owner.ownerKind === 'mcp_agent') {
    await writeAgentAudit({
      tenant: owner.tenant,
      agentId: owner.ownerConnectionId,
      tool: `events/${entry.operation}`,
      ok: entry.decision === 'allow',
      decision: entry.decision,
      resultSummary: JSON.stringify({ event_name: entry.eventName, error_code: entry.errorCode }),
    });
  }
}
