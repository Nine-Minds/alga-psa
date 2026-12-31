import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { AccountingExternalChange, AdjustmentAccountingBinding, AdjustmentAccountingRemoteRecord } from '@alga-psa/types';
import type { AdjustmentOwnershipDispute } from './adjustmentDelivery';

export type Destination = Pick<AdjustmentAccountingBinding, 'tenantId' | 'adapterType' | 'targetRealm' | 'organisationId'>;

export interface InboundIssue {
  id: string;
  type: AccountingExternalChange['entityType'];
  version: string | null;
  previouslyVerifiedVersion: string | null;
  deleted: boolean;
  reference?: string;
  destination?: Destination;
  identityConflict?: boolean;
  standaloneUnboundDeletion?: boolean;
  ownershipConflict?: AdjustmentOwnershipDispute;
}
export type StandaloneObservation = { remote: InboundIssue; reason: string };

export function standaloneObservations(contextData: Record<string, unknown>): StandaloneObservation[] {
  const stored = contextData.unresolved_observations as StandaloneObservation[] | undefined;
  // Tasks filed by older workers retain the last observed record at the top level.
  return stored ?? (contextData.remote ? [{ remote: contextData.remote as InboundIssue, reason: String(contextData.reason) }] : []);
}

export function recordIdentity(id: string, type: InboundIssue['type'], destination: Destination) {
  // The durable step key uses the canonical provider organisation. Keep the
  // observed realm in the issue for exact echo and standalone task matching.
  const { tenantId, adapterType, organisationId } = destination;
  return { id, type, destination: { tenantId, adapterType, organisationId } };
}

export async function inboundClaims(conn: Knex, identity: ReturnType<typeof recordIdentity>) {
  const rows = await tenantDb(conn, identity.destination.tenantId)
    .table<{ op_id: string; pending_inbound: InboundIssue[] }>('algapay_accounting_reconciliations')
    .whereRaw('pending_inbound @> ?::jsonb', [JSON.stringify([identity])]).select('op_id', 'pending_inbound');
  return rows.flatMap(row => row.pending_inbound.flatMap(issue =>
    issue.destination && isDeepStrictEqual(recordIdentity(issue.id, issue.type, issue.destination), identity)
      ? [{ operationId: row.op_id, issue }] : []));
}

export async function standaloneClaims(conn: Knex, identity: ReturnType<typeof recordIdentity>) {
  const tasks = await tenantDb(conn, identity.destination.tenantId)
    .table<{
      context_data: Record<string, unknown>;
      task_definition_type: string;
      system_task_definition_task_type: string;
      status: string;
    }>('workflow_tasks').where({
      task_definition_type: 'system',
      system_task_definition_task_type: 'accounting_sync_drift',
    }).whereIn('status', ['pending', 'in_progress'])
    .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound'])
    .where(query => query
      .whereRaw("context_data->'unresolved_observations' @> ?::jsonb", [JSON.stringify([{ remote: identity }])])
      .orWhereRaw("context_data->'remote' @> ?::jsonb", [JSON.stringify(identity)]))
    .select('context_data');
  return tasks.flatMap(task => standaloneObservations(task.context_data)).filter(({ remote }) =>
    remote.destination && isDeepStrictEqual(recordIdentity(remote.id, remote.type, remote.destination), identity));
}

export async function hasPendingDeletion(conn: Knex, record: AdjustmentAccountingRemoteRecord) {
  const identity = recordIdentity(record.remoteId, record.entityType, record.binding);
  return (await inboundClaims(conn, identity)).some(({ issue }) => issue.deleted) ||
    (await standaloneClaims(conn, identity)).some(({ remote }) => remote.deleted);
}
