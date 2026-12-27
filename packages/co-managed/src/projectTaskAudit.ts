import { canonicalHash } from './canonicalHash';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { withCoManagedSharedWork, type CoManagedSharedResource, type CoManagedSharedWorkContext } from './sharedWork';
import { recordCoManagedWorkAudit } from './sharedWorkAudit';
import { CoManagedSharedWorkError, snapshotCoManagedSessionActor, isCoManagedUuid, type CoManagedSessionActor } from './sharedWorkIdentity';
import { projectCoManagedActorAttribution, projectCoManagedChanges } from './sharedWorkProjection';
import { canExposeCoManagedPhaseStatusMappings, coManagedProjectFamilyMask, coManagedTaskChangeAliases } from './projectFieldMask';
import { assertCoManagedProjectWorkServed } from './projectTaskGate';

export const CO_MANAGED_TASK_AUDIT_OPERATIONS = ['co_managed_project_task_update', 'co_managed_project_task_assignment'] as const;
export type CoManagedTaskAuditOperation = typeof CO_MANAGED_TASK_AUDIT_OPERATIONS[number];

/** Stable digest of a command's meaning. Same operation id + same hash = replay; same id + other hash = misuse. */
export function coManagedRequestHash(kind: string, resource: CoManagedSharedResource, body: unknown): string {
  return canonicalHash({ kind, tenant: resource.tenant, relationshipId: resource.relationshipId, id: resource.id, body });
}

/**
 * Idempotency in app code only (no triggers, PLAN §3): every shared command writes an audit entry in the customer
 * tenant carrying its operation id, request hash and receipt. A repeat of the same operation id returns that
 * receipt without writing; the same id with a different hash is refused. Called inside the admitted transaction,
 * after the reference row lock, so two concurrent replays serialise on the lock and the second one sees the entry.
 */
export async function findCoManagedTaskReplay<Receipt>(context: CoManagedSharedWorkContext, operationId: string, requestHash: string): Promise<Receipt | null> {
  const row = await tenantDb(context.trx, context.resource.tenant).table('audit_logs')
    .where({ table_name: 'project_tasks', record_id: context.resource.id }).whereIn('operation', [...CO_MANAGED_TASK_AUDIT_OPERATIONS])
    .whereRaw("details->>'operation_id' = ?", [operationId]).first('details');
  if (!row) return null;
  const details = row.details ?? {};
  if (details.actor_tenant !== context.actor.tenant || details.actor_user_id !== context.actor.userId || details.request_hash !== requestHash) throw new CoManagedSharedWorkError();
  return details.receipt as Receipt;
}

export async function recordCoManagedTaskAudit(context: CoManagedSharedWorkContext, input: {
  operation: CoManagedTaskAuditOperation; operationId: string; requestHash: string; changes: Record<string, unknown>; receipt: unknown;
}) {
  await recordCoManagedWorkAudit(context, { operation: input.operation, operationId: input.operationId,
    changes: input.changes, details: { request_hash: input.requestHash, receipt: input.receipt } });
}

export interface CoManagedTaskHistoryEntry {
  auditId: string; at: string; operation: CoManagedTaskAuditOperation; authorName: string; organizationName: string; changes: Record<string, unknown>;
}

/** Historical mappings can differ from the current task status. Only disclose a transition
 * when both ends are known to be project-wide if the reader cannot see phase associations. */
async function projectHistoryChanges(context: CoManagedSharedWorkContext, rows: { changed_data: Record<string, unknown> | null }[]) {
  const changes = rows.map(row => projectCoManagedChanges(context.redactedFields, row.changed_data, coManagedTaskChangeAliases));
  if (canExposeCoManagedPhaseStatusMappings(context.redactedFields)) return changes;

  const ids = new Set<string>();
  for (const change of changes) {
    const status = change.project_status_mapping_id;
    if (!status || typeof status !== 'object') continue;
    for (const value of Object.values(status)) if (isCoManagedUuid(value)) ids.add(value.toLowerCase());
  }
  const visible = new Set<string>();
  if (ids.size) {
    const owner = tenantDb(context.trx, context.resource.tenant);
    const query = owner.table('project_tasks as task').where('task.task_id', context.resource.id);
    owner.tenantJoin(query, 'project_phases as phase', 'task.phase_id', 'phase.phase_id');
    owner.tenantJoin(query, 'project_status_mappings as psm', 'phase.project_id', 'psm.project_id');
    const mappings = await query.whereNull('psm.phase_id').whereIn('psm.project_status_mapping_id', [...ids])
      .select('psm.project_status_mapping_id');
    for (const mapping of mappings) visible.add(mapping.project_status_mapping_id);
  }
  const allowed = (value: unknown) => value === null || (isCoManagedUuid(value) && visible.has(value.toLowerCase()));
  for (const change of changes) {
    const status = change.project_status_mapping_id;
    if (!status || typeof status !== 'object' || !('from' in status) || !('to' in status) || !allowed(status.from) || !allowed(status.to)) {
      delete change.project_status_mapping_id;
    }
  }
  return changes;
}

/** Newest-first change history for one shared task: qualified (name + organisation) authors, redacted fields removed. */
export async function listCoManagedProjectTaskHistory(db: Knex, inputActor: CoManagedSessionActor, inputResource: CoManagedSharedResource,
  options: { limit?: number } = {}): Promise<CoManagedTaskHistoryEntry[]> {
  const actor = snapshotCoManagedSessionActor(inputActor);
  if (!inputResource || inputResource.kind !== 'project_task' || ![inputResource.tenant, inputResource.id, inputResource.relationshipId].every(isCoManagedUuid)) throw new CoManagedSharedWorkError();
  const resource: CoManagedSharedResource = { kind: 'project_task', tenant: inputResource.tenant.toLowerCase(), id: inputResource.id.toLowerCase(), relationshipId: inputResource.relationshipId.toLowerCase() };
  const limit = Number.isInteger(options.limit) && options.limit! > 0 ? Math.min(options.limit!, 100) : 50;
  await assertCoManagedProjectWorkServed(actor.tenant);
  return withCoManagedSharedWork(db, actor, resource, 'read', async context => {
    if (coManagedProjectFamilyMask(context.redactedFields, 'project_task').dropRow) throw new CoManagedSharedWorkError();
    const rows = await tenantDb(context.trx, resource.tenant).table('audit_logs')
      .where({ table_name: 'project_tasks', record_id: resource.id }).whereIn('operation', [...CO_MANAGED_TASK_AUDIT_OPERATIONS])
      .whereRaw("details->>'relationship_id' = ?", [resource.relationshipId]).orderBy('timestamp', 'desc').orderBy('audit_id').limit(limit)
      .select('audit_id', 'timestamp', 'operation', 'changed_data', 'details');
    const projected = await projectHistoryChanges(context, rows);
    return rows.map((row: any, index: number) => {
      const changes = Object.fromEntries(Object.entries(projected[index]).map(([field, change]) =>
        // The stored audit row keeps MSP user/team ids; the history shown to the customer carries display names only (after redaction).
        field === 'msp_assignee' && change && typeof change === 'object'
          ? [field, { kind: (change as any).kind, name: (change as any).name }] : [field, change]));
      const attribution = projectCoManagedActorAttribution(context.redactedFields, row.details);
      return { auditId: row.audit_id, at: new Date(row.timestamp).toISOString(), operation: row.operation, ...attribution, changes };
    });
  });
}
