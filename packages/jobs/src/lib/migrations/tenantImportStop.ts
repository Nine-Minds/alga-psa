import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { NOT_RECONCILED_PREFIX, RECORDS_FAILED, differenceOf } from './tenantImportAdmission';
import { MIGRATION_PHASE_ORDER } from './types';
import type { TenantImportFailedRecord, TenantImportFailureReason, TenantImportStop } from './types';

/** Records of each type a screen names; the counts beside them are always whole. */
const NAMED = 5;

/** The database's own sentence, without the statement the driver puts before it. */
const withoutStatement = (message: string): string => message.replace(/^\s*(?:insert|update|select|delete|with)\b[\s\S]* - /i, '');

const REASONS: ReadonlyArray<readonly [RegExp, TenantImportFailureReason]> = [
  [/^Unapplied |violates foreign key|no supported applied owner|no applied ticket|has not been applied|was not imported/i, 'DEPENDENCY'],
  [/duplicate key value/i, 'DUPLICATE'],
  [/violates not-null constraint/i, 'MISSING_VALUE'],
  [/violates check constraint|violates exclusion constraint|invalid input|out of range|value too long|Unsupported /i, 'INVALID_VALUE'],
];

export function failureReason(entity: string, message: string): TenantImportFailureReason {
  return REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? (entity === 'files' ? 'FILE' : 'OTHER');
}

const phase = (entity: string): number => (MIGRATION_PHASE_ORDER as readonly string[]).indexOf(entity);
const parsed = (value: unknown): any => typeof value === 'string' ? JSON.parse(value) : value;

/**
 * Why an admitted import stands still, from what its worker left behind. A record that a later
 * attempt wrote is no longer a failure; one that no attempt has written yet still is.
 */
export async function loadImportStop(knex: Knex, tenant: string, job: Record<string, any>): Promise<TenantImportStop> {
  const own = tenantDb(knex, tenant), jobId = job.migration_job_id;
  const unwritten = () => own.table('migration_staged_records as s').where('s.migration_job_id', jobId)
    .whereExists(function () {
      this.select(knex.raw('1')).from('migration_record_outcomes as o').where('o.tenant', tenant).whereRaw('o.tenant = s.tenant')
        .whereRaw('o.migration_staged_record_id = s.migration_staged_record_id').where('o.action', 'failed');
    })
    .whereNotExists(function () {
      this.select(knex.raw('1')).from('migration_identity_mappings as m').where('m.tenant', tenant).whereRaw('m.tenant = s.tenant')
        .whereRaw('m.namespace = s.namespace')
        .whereRaw('m.entity_type = s.entity_type').whereRaw('m.source_record_id = s.source_record_id');
    });
  const counted: Array<{ entity_type: string; count: string }> = await unwritten().groupBy('s.entity_type').select('s.entity_type').count({ count: '*' });
  const failed = Object.fromEntries(counted.map(row => [row.entity_type, Number(row.count)]));
  const records: TenantImportFailedRecord[] = [];
  for (const entity of Object.keys(failed).sort((left, right) => phase(left) - phase(right))) {
    records.push(...await firstFailures(knex, tenant, jobId, () => unwritten().where('s.entity_type', entity)));
  }
  // What failed by itself before what only waited for another record.
  records.sort((left, right) => Number(left.reason === 'DEPENDENCY') - Number(right.reason === 'DEPENDENCY'));

  const error: string | null = job.error ?? null;
  const stop = { failed, records, blockers: [], detail: null };
  if (counted.length) return { ...stop, code: 'RECORDS_FAILED', detail: !error || error.startsWith(RECORDS_FAILED) ? null : withoutStatement(error) };
  if (job.state === 'blocked') {
    const report = await own.table('migration_reports').where({ migration_job_id: jobId, report_type: 'preflight' }).first('summary');
    const issues: Array<{ severity: string; code: string; entityType?: string }> = parsed(report?.summary)?.issues ?? [];
    return { ...stop, code: 'BLOCKED', blockers: issues.filter(issue => issue.severity === 'blocking')
      .map(issue => ({ code: issue.code, ...(issue.entityType ? { entity: issue.entityType } : {}) })) };
  }
  // The runner's bookkeeping found the job without its worker.
  if (['scheduling_failed', 'preparation_abandoned'].includes(job.failure_code) || !['failed', 'cancelled'].includes(job.state)) return { ...stop, code: 'INTERRUPTED' };
  if (!error || job.state === 'cancelled') return { ...stop, code: null };
  if (error === 'TENANT_IMPORT_PERMISSION_DENIED') return { ...stop, code: 'PERMISSION_DENIED' };
  if (error.startsWith(NOT_RECONCILED_PREFIX)) {
    const { difference, detail } = JSON.parse(error.slice(NOT_RECONCILED_PREFIX.length));
    return { ...stop, code: 'NOT_RECONCILED', difference, detail };
  }
  return { ...stop, code: 'OTHER', detail: withoutStatement(error) };
}

/** In the order they failed, records that only waited for another last. */
async function firstFailures(knex: Knex, tenant: string, jobId: string, unwritten: () => Knex.QueryBuilder): Promise<TenantImportFailedRecord[]> {
  const own = tenantDb(knex, tenant);
  const latest = await own.table('migration_record_outcomes').where({ migration_job_id: jobId, action: 'failed' })
    .whereIn('migration_staged_record_id', unwritten().select('s.migration_staged_record_id'))
    .orderByRaw("(errors::text ~ 'Unapplied |violates foreign key')").orderBy('attempt', 'desc').orderBy('created_at').limit(NAMED * 5)
    .select('migration_staged_record_id', 'errors');
  const errors = new Map<string, string>();
  for (const row of latest) {
    if (errors.size < NAMED && !errors.has(row.migration_staged_record_id)) errors.set(row.migration_staged_record_id, (parsed(row.errors) ?? []).join('; '));
  }
  const staged = new Map<string, Record<string, any>>((await own.table('migration_staged_records').whereIn('migration_staged_record_id', [...errors.keys()])
    .select('migration_staged_record_id', 'entity_type', 'source_record_id', 'payload')).map(row => [row.migration_staged_record_id, row]));
  return [...errors].map(([id, message]) => {
    const { entity_type: entity, source_record_id, payload } = staged.get(id)!;
    const detail = withoutStatement(message);
    return { entity, name: differenceOf({ entity, payload: parsed(payload) })?.name ?? String(source_record_id), reason: failureReason(entity, detail), detail };
  });
}
