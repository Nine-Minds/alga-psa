import type { Knex } from 'knex';
import { validate as isUuid } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import type { AdjustmentAccountingRemoteRecord, AdjustmentAccountingStepRequest } from '@alga-psa/types';
import type { ExternalEntityMappingRow } from '@alga-psa/billing/services/accountingSync/syncMappingLedger';
import { recordIdentity, standaloneObservations, type Destination, type InboundIssue } from './adjustmentInboundEvidence';

const STEPS = 'algapay_accounting_steps';
const JOURNAL = 'algapay_accounting_evidence';

export type AbsentWriteHold = 'accepted_remote_record_missing' | 'possible_remote_deletion';

/**
 * Whether AlgaPay or ordinary sync already knows this provider record as its
 * own, which rules it out as the entry of an unmapped write. A record whose
 * entity type cannot be established stays unknown.
 */
export async function isKnownAccountingRecord(
  conn: Knex, destination: Destination, type: InboundIssue['type'], id: string, realms: string[] = [],
) {
  const db = tenantDb(conn, destination.tenantId);
  if (await db.table(STEPS).where({
    adapter_type: destination.adapterType, organisation_id: destination.organisationId, entity_type: type, remote_id: id,
  }).first('reference')) return true;

  const mappings = await db.table<ExternalEntityMappingRow>('tenant_external_entity_mappings')
    .where({ integration_type: destination.adapterType, external_entity_id: id })
    .whereIn('external_realm_id', [destination.targetRealm, destination.organisationId, ...realms]);
  for (const mapping of mappings) {
    const { organisationId, entityType } = mapping.metadata ?? {};
    if (organisationId && organisationId !== destination.organisationId) continue;
    if (entityType) {
      if (entityType === type) return true;
    } else if (mapping.alga_entity_type === 'invoice_payment' || mapping.alga_entity_type === 'credit_application') {
      if (type === 'Payment') return true;
    } else if (mapping.alga_entity_type === 'invoice' && isUuid(mapping.alga_entity_id)) {
      // Invoices and credit notes share a mapping type but not a provider one.
      const invoice = await db.table('invoices').where({ invoice_id: mapping.alga_entity_id }).first('total_amount');
      if (invoice && type === (Number(invoice.total_amount) < 0 ? 'CreditMemo' : 'Invoice')) return true;
    }
  }
  return false;
}

/** Deletions in this organisation that no verification or manual closure has settled. */
async function unsettledDeletions(conn: Knex, { tenantId, adapterType, organisationId }: Destination) {
  const db = tenantDb(conn, tenantId);
  const destination = { tenantId, adapterType, organisationId };
  const unowned = await db.table(JOURNAL).where({ kind: 'unowned_deletion_observed' })
    .whereRaw('evidence @> ?::jsonb', [JSON.stringify({ destination })])
    .select<{ evidence: InboundIssue }[]>('evidence');
  const reconciliations = await db.table('algapay_accounting_reconciliations')
    .whereRaw('pending_inbound @> ?::jsonb', [JSON.stringify([{ deleted: true, destination }])])
    .select<{ pending_inbound: InboundIssue[] }[]>('pending_inbound');
  // A dismissed or cancelled task keeps its unresolved observations.
  const tasks = await db.table('workflow_tasks')
    .where({ task_definition_type: 'system', system_task_definition_task_type: 'accounting_sync_drift' })
    .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound'])
    .whereRaw("context_data->>'adapter_type' = ?", [adapterType])
    .select<{ context_data: Record<string, unknown> }[]>('context_data');
  return [
    ...unowned.map(row => row.evidence),
    ...reconciliations.flatMap(row => row.pending_inbound),
    ...tasks.flatMap(task => standaloneObservations(task.context_data).map(observation => observation.remote)),
  ].filter(issue => issue.deleted && issue.destination?.tenantId === tenantId &&
    issue.destination.adapterType === adapterType && issue.destination.organisationId === organisationId);
}

/**
 * A provider record cannot be deleted before it is written. Every timestamp
 * here was taken at or after the observation, so an earlier one is proof.
 */
async function observedBefore(conn: Knex, issue: InboundIssue, instant: Date) {
  const identity = recordIdentity(issue.id, issue.type, issue.destination!);
  const db = tenantDb(conn, identity.destination.tenantId);
  const deletion = { ...identity, deleted: true };
  if (await db.table(JOURNAL).where('created_at', '<', instant).where(builder => builder
    .where(query => query.where({ kind: 'unowned_deletion_observed' })
      .whereRaw('evidence @> ?::jsonb', [JSON.stringify(deletion)]))
    .orWhere(query => query.where({ kind: 'inbound_review' })
      .whereRaw("evidence->'remote' @> ?::jsonb", [JSON.stringify(deletion)])))
    .first('event_id')) return true;
  return Boolean(await db.table('workflow_tasks')
    .where({ task_definition_type: 'system', system_task_definition_task_type: 'accounting_sync_drift' })
    .whereRaw("context_data->>'entity_type' = ?", ['algapay_adjustment_inbound'])
    .whereRaw("context_data->'remote' @> ?::jsonb", [JSON.stringify(identity)])
    .whereRaw("(context_data->>'first_deletion_observed_at')::timestamptz < ?", [instant])
    .first('task_id'));
}

/**
 * Decide whether an `absent` lookup may lead to a write. The provider also
 * reports absent for an entry it accepted and someone then deleted, so any
 * sign of that holds the step for a person.
 */
export async function absentWriteHold(
  conn: Knex, operationId: string, request: AdjustmentAccountingStepRequest,
): Promise<AbsentWriteHold | undefined> {
  const { binding, step, reference } = request;
  const journal = (kind: string) => tenantDb(conn, binding.tenantId).table(JOURNAL).where({ op_id: operationId, kind });
  const stepJournal = (kind: string) => journal(kind)
    .whereRaw("evidence->>'step' = ? AND evidence->>'reference' = ?", [step, reference]);
  const intents = await stepJournal('write_started').orderBy('created_at')
    .select<{ created_at: Date; evidence: { attemptId: string } }[]>('created_at', 'evidence');
  if (intents.length && await journal('write_returned')
    .whereRaw("evidence->>'outcome' = 'acknowledged' AND evidence->>'attemptId' = ANY(?::text[])",
      [intents.map(intent => intent.evidence.attemptId)])
    .first('event_id')) return 'accepted_remote_record_missing';
  // The journal keeps a record only when it matched the step. A record that
  // another step holds was never this step's entry.
  const sightings = await stepJournal('lookup').whereRaw("evidence->>'outcome' = 'found' AND evidence->'record' IS NOT NULL")
    .select<{ evidence: { record: AdjustmentAccountingRemoteRecord } }[]>('evidence');
  for (const { evidence: { record } } of sightings) {
    if (!await tenantDb(conn, binding.tenantId).table(STEPS).where({
      adapter_type: binding.adapterType, organisation_id: binding.organisationId,
      entity_type: record.entityType, remote_id: record.remoteId,
    }).whereNot({ reference }).first('reference')) return 'accepted_remote_record_missing';
  }
  if (!intents.length) return;

  const checked = new Set<string>();
  for (const issue of await unsettledDeletions(conn, binding)) {
    const key = JSON.stringify([issue.type, issue.id]);
    if (checked.has(key)) continue;
    checked.add(key);
    // The step's entity type is the provider's choice, so no type is excluded.
    if (!await isKnownAccountingRecord(conn, issue.destination!, issue.type, issue.id, [binding.targetRealm]) &&
      !await observedBefore(conn, issue, intents[0].created_at)) return 'possible_remote_deletion';
  }
}
