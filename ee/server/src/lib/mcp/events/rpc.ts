import logger from '@alga-psa/core/logger';
import { runWithTenant } from '@alga-psa/db';
import { auditSubscriptionCall, type SubscriptionAuditEntry } from './audit';
import { DIALECTS, logDialectSignals, signalledDialect } from './dialects';
import type { McpEventsOwner } from './owner';
import { EventsRpcError, isKnownEventName, listEventDefinitions, methodNotFound } from './protocol';
import { getMcpEventsSettings } from './settings';
import { subscribe, unsubscribe } from './subscriptions';

const RPC_INTERNAL_ERROR = -32603;
const METHODS = ['events/list', 'events/subscribe', 'events/unsubscribe'];

export type EventsRpcOutcome =
  | { result: Record<string, unknown> }
  | { error: { code: number; message: string; data?: Record<string, unknown> } };

function toRpcError(error: unknown, owner: McpEventsOwner, method: string): EventsRpcError {
  if (error instanceof EventsRpcError) return error;
  // The class only: a database error message can carry bound values.
  logger.error('[McpEvents] Request failed', {
    tenant: owner.tenant,
    method,
    errorClass: error instanceof Error ? error.constructor.name : typeof error,
  });
  return new EventsRpcError(RPC_INTERNAL_ERROR, 'Internal error');
}

/** Answers one `events/*` call for the durable owner behind the credential. */
export async function handleEventsRpc(
  owner: McpEventsOwner,
  method: string,
  params: unknown,
  protocolVersionHeader: string | null,
): Promise<EventsRpcOutcome> {
  return runWithTenant(owner.tenant, async () => {
    try {
      if (!METHODS.includes(method) || !(await getMcpEventsSettings(owner.tenant)).enabled) {
        throw methodNotFound(method);
      }
      if (method === 'events/list') return { result: { resultType: 'complete', events: listEventDefinitions() } };
      return { result: await changeSubscription(owner, method, params, protocolVersionHeader) };
    } catch (error) {
      const { code, message, data } = toRpcError(error, owner, method);
      return { error: { code, message, ...(data ? { data } : {}) } };
    }
  });
}

async function changeSubscription(
  owner: McpEventsOwner,
  method: string,
  params: unknown,
  protocolVersionHeader: string | null,
): Promise<Record<string, unknown>> {
  const name = (params as { name?: unknown } | null | undefined)?.name;
  const signalled = signalledDialect(params);
  const dialect = DIALECTS[signalled ?? 'spec'];
  logDialectSignals(method, params, protocolVersionHeader, signalled);

  const entry: SubscriptionAuditEntry = {
    operation: method === 'events/subscribe' ? 'subscribe' : 'unsubscribe',
    eventName: isKnownEventName(name) ? name : null,
    webhookId: null,
    decision: 'allow',
    errorCode: null,
  };
  try {
    if (method === 'events/unsubscribe') {
      entry.webhookId = (await unsubscribe(owner, params)).webhookId;
      return {};
    }
    return await subscribe(owner, params, {
      dialect,
      signalled,
      onRow: ({ webhookId, renewal }) => {
        entry.webhookId = webhookId;
        entry.operation = renewal ? 'renew' : 'subscribe';
      },
    });
  } catch (error) {
    entry.errorCode = error instanceof EventsRpcError ? error.code : RPC_INTERNAL_ERROR;
    entry.decision = entry.errorCode === dialect.codes.forbidden ? 'deny' : 'error';
    throw error;
  } finally {
    await auditSubscriptionCall(owner, entry);
  }
}
