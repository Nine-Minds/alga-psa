import { isDeepStrictEqual } from 'node:util';
import { tenantDb } from '@alga-psa/db';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import type { Knex } from 'knex';
import { IMPORTED_AUDIT_OPERATION } from '../auditEntryPolicy';
import type { ApplierContext } from './context';

interface HistoryReferences {
  actor: { entityType: AmpEntityType; id: string } | null;
  record: { entityType: AmpEntityType; id: string } | null;
}

async function historyReferences(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<HistoryReferences> {
  const linked = async (entityType: AmpEntityType, column: string) => {
    if (payload[column] == null) return null;
    const id = await context.resolveReference(trx, entityType, String(payload[column]));
    if (!id) throw new Error(`Unapplied dependency: audit_entries.${column}`);
    return { entityType, id };
  };
  return { actor: await linked('people', 'actor_package_record_id'),
    record: await linked(payload.record_entity as AmpEntityType, 'record_package_record_id') };
}

/**
 * An entry of another workspace's audit log, kept as history. Its operation and record type are not repeated in
 * the columns that describe an action here: nobody did this in this workspace, and the features that read their
 * own entries back must not take it for one of theirs. The export unwraps it again (`auditEntries.ts`).
 */
export async function auditHistoryRow(trx: Knex.Transaction, context: ApplierContext, id: string, payload: Record<string, unknown>) {
  return { user_id: null, operation: IMPORTED_AUDIT_OPERATION, table_name: 'audit_logs', record_id: id, timestamp: payload.occurred_at, changed_data: {},
    details: { amp_entity: 'audit_entries', amp_record: payload, amp_references: await historyReferences(trx, context, payload) } };
}

export async function assertAuditHistory(trx: Knex.Transaction, context: ApplierContext, id: string, payload: Record<string, unknown>): Promise<void> {
  const kept = await tenantDb(trx, context.tenant).table('audit_logs').where({ audit_id: id, operation: IMPORTED_AUDIT_OPERATION }).first('user_id', 'details');
  if (!kept || kept.user_id !== null) throw new Error('Missing audit history');
  if (!isDeepStrictEqual(kept.details?.amp_record, payload)) throw new Error('Audit history mismatch');
  if (!isDeepStrictEqual(kept.details?.amp_references, await historyReferences(trx, context, payload))) throw new Error('Audit history reference mismatch');
}
