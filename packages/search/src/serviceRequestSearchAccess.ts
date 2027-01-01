import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { applyServiceRequestVisibilityFilter } from '@alga-psa/authorization/portal/visibility';
import {
  compileServiceRequestRowAdmission,
  projectReadableServiceRequestRows,
  serviceRequestHasRowPolicies,
  type ServiceRequestAuthorizationRow,
  type ServiceRequestReadScope,
} from '@alga-psa/authorization/serviceRequestReadAuthorization';
import { flattenJsonbPayload } from './normalize';
import type { SqlFragment } from './sql';

export const SERVICE_REQUEST_SEARCH_TYPE = 'service_request_submission';

export interface ServiceRequestSearchSource extends ServiceRequestAuthorizationRow {
  source_updated_at: Date;
  request_name?: string | null;
  submitted_payload?: unknown;
  url?: string;
}

/** Millisecond precision, so a timestamp read back as a Date (projection, page cursor) still matches. */
const sourceUpdatedAt = "date_trunc('milliseconds', coalesce(submission.updated_at, submission.created_at))";

export function serviceRequestSearchSource(knex: Knex, tenant: string, clientIds: readonly string[] | null) {
  const query = tenantDb(knex, tenant).table<ServiceRequestSearchSource>('service_request_submissions as submission');
  if (clientIds !== null) query.whereIn('submission.client_id', [...clientIds]);
  return query;
}

export function selectServiceRequestSearchContent(knex: Knex, query: Knex.QueryBuilder<ServiceRequestSearchSource>) {
  return query.select<ServiceRequestSearchSource[]>(
    'submission.tenant', 'submission.submission_id', 'submission.client_id', 'submission.contact_id',
    'submission.updated_at', 'submission.created_at',
    'submission.submitted_by_user_id', 'submission.requester_user_id',
    'submission.request_name', 'submission.submitted_payload',
    knex.raw(`${sourceUpdatedAt} AS source_updated_at`),
    knex.raw("'/msp/service-requests/' || submission.submission_id::text AS url"),
  );
}

/**
 * The index row of a submission. It only says the request is indexed and carries ACL hints; every
 * searchable field comes from the live row, so an index row older than its source still counts.
 */
export function currentServiceRequestIndexRow(index: string) {
  return `${index}.tenant = submission.tenant
      AND ${index}.object_id = submission.submission_id::text
      AND ${index}.client_scope_id = submission.client_id`;
}

export interface ServiceRequestSearchAccess {
  source: SqlFragment;
  /** An unsupported row rule or a field policy needs the shared JS kernel/projector. */
  scanScope?: ServiceRequestReadScope;
  /** Further subjects (act-as) whose scope a scanned row must also satisfy. */
  additionalScanScopes?: readonly ServiceRequestReadScope[];
}

export function prepareServiceRequestSearchAccess(
  knex: Knex,
  scope: ServiceRequestReadScope | readonly ServiceRequestReadScope[],
  clientIds: readonly string[] | null,
): ServiceRequestSearchAccess | undefined {
  const scopes = ([] as ServiceRequestReadScope[]).concat(scope);
  if (scopes.length === 0 || scopes.some((entry) => entry.contactVisibility === null)) return undefined;

  let source = serviceRequestSearchSource(knex, scopes[0].tenant, clientIds);
  let needsScan = false;
  for (const entry of scopes) {
    const compiled = source.clone();
    if (compileServiceRequestRowAdmission(compiled, entry).supported) {
      source = compiled;
      needsScan ||= serviceRequestHasRowPolicies(entry);
      continue;
    }
    needsScan = true;
    if (entry.contactVisibility) {
      applyServiceRequestVisibilityFilter(source, entry.contactVisibility, {
        clientColumn: 'submission.client_id',
        contactColumn: 'submission.contact_id',
      });
    }
  }
  const statement = selectServiceRequestSearchContent(knex, source).toSQL();
  return {
    source: { sql: statement.sql, bindings: statement.bindings as Knex.RawBinding[] },
    scanScope: needsScan ? scopes[0] : undefined,
    additionalScanScopes: needsScan ? scopes.slice(1) : undefined,
  };
}

/** What two subjects' projections of one value both still show. */
function sharedProjection(a: unknown, b: unknown): unknown {
  if (Object.is(a, b)) return a;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime() ? a : undefined;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length ? a.map((item, index) => sharedProjection(item, b[index])) : undefined;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const other = b as Record<string, unknown>;
    return Object.fromEntries(Object.entries(a)
      .filter(([key]) => Object.hasOwn(other, key))
      .map(([key, value]) => [key, sharedProjection(value, other[key])]));
  }
  return undefined;
}

async function projectForEveryScope(
  trx: Knex.Transaction,
  scopes: readonly ServiceRequestReadScope[],
  rows: ServiceRequestSearchSource[],
): Promise<ServiceRequestSearchSource[]> {
  let admitted = await projectReadableServiceRequestRows(trx, scopes[0], rows);
  for (const scope of scopes.slice(1)) {
    // Each subject decides on the stored row, not on another subject's projection of it.
    const projected = new Map(
      (await projectReadableServiceRequestRows(trx, scope, rows)).map((row) => [row.submission_id, row]),
    );
    admitted = admitted.flatMap((row) => {
      const other = projected.get(row.submission_id);
      return other ? [sharedProjection(row, other) as ServiceRequestSearchSource] : [];
    });
  }
  return admitted;
}

const PROJECTION_BATCH_SIZE = 64;

/**
 * Process bounded keyset batches through the shared projector. Keep only projected search
 * fields in a transaction-local relation so SQL can compute global counts and page boundaries.
 */
export async function withServiceRequestSearchProjection<T>(
  knex: Knex,
  access: ServiceRequestSearchAccess,
  run: (connection: Knex, projectedTable?: string) => Promise<T>,
): Promise<T> {
  const scope = access.scanScope;
  if (!scope) return run(knex);
  const scopes = [scope, ...(access.additionalScanScopes ?? [])];
  return knex.transaction(async trx => {
    const table = `sr_search_${randomUUID().replaceAll('-', '')}`;
    await trx.raw(`CREATE TEMP TABLE ?? (
      object_id text PRIMARY KEY, source_updated_at timestamptz NOT NULL, title text, body text
    ) ON COMMIT DROP`, [table]);

    const index = tenantDb(trx, scope.tenant).table('app_search_index as i').select(trx.raw('1'))
      .where('i.object_type', SERVICE_REQUEST_SEARCH_TYPE).whereRaw(currentServiceRequestIndexRow('i'));
    const candidates = trx
      .from<ServiceRequestSearchSource>(trx.raw(`(${access.source.sql}) AS submission`, access.source.bindings))
      .select('submission_id', 'client_id', 'contact_id', 'submitted_by_user_id', 'requester_user_id',
        'request_name', 'submitted_payload', 'source_updated_at', 'url')
      .whereExists(index)
      .orderBy('submission_id')
      .limit(PROJECTION_BATCH_SIZE);

    let after: string | undefined;
    for (;;) {
      const batch = candidates.clone();
      if (after) batch.where('submission_id', '>', after);
      const rows = await batch;
      const projected = await projectForEveryScope(trx, scopes, rows);
      const documents = projected.flatMap(row => row.url && row.source_updated_at ? [{
        object_id: row.submission_id,
        source_updated_at: row.source_updated_at,
        title: row.request_name ?? null,
        body: flattenJsonbPayload(row.submitted_payload) || null,
      }] : []);
      // write-admission: exempt — fills this transaction's own temporary search table; no stored record is written.
      if (documents.length > 0) await trx.withSchema('pg_temp').table(table).insert(documents);
      if (rows.length < PROJECTION_BATCH_SIZE) break;
      after = rows[rows.length - 1].submission_id;
    }

    const result = await run(trx, table);
    // Savepoints do not fire ON COMMIT DROP when the caller owns the outer transaction.
    await trx.raw('DROP TABLE pg_temp.??', [table]);
    return result;
  });
}

const INDEX_COLUMNS = [
  'tenant', 'object_type', 'object_id', 'parent_type', 'parent_id', 'title', 'subtitle', 'body',
  'url', 'metadata', 'visible_to_user_ids', 'visible_to_roles', 'is_internal_only', 'is_private',
  'client_scope_id', 'required_permission', 'search_vector', 'source_updated_at',
];

/** Keep index ACL hints while deriving all searchable fields from an authorized live source. */
export function projectServiceRequestSearchIndex(
  index: SqlFragment,
  access: ServiceRequestSearchAccess,
  projectedTable?: string,
): SqlFragment {
  if (access.scanScope && !projectedTable) {
    throw new Error('Service request field projection requires a projected relation.');
  }
  const title = projectedTable ? 'doc.title' : 'submission.request_name';
  const body = projectedTable ? 'doc.body' : 'public.search_service_request_answers(submission.submitted_payload)';
  const projectedColumns: Record<string, string> = {
    title,
    body,
    url: 'submission.url',
    subtitle: 'NULL::text',
    parent_type: 'NULL::text',
    parent_id: 'NULL::text',
    metadata: "'{}'::jsonb",
    source_updated_at: 'submission.source_updated_at',
    search_vector: `setweight(public.process_large_lexemes(coalesce(${title}, '')), 'A') || setweight(public.process_large_lexemes(coalesce(${body}, '')), 'C')`,
  };
  return {
    sql: `(
      SELECT ${INDEX_COLUMNS.map(column => `s.${column}`).join(', ')}
      FROM ${index.sql}
      WHERE s.object_type <> '${SERVICE_REQUEST_SEARCH_TYPE}'
      UNION ALL
      SELECT ${INDEX_COLUMNS.map(column => `${projectedColumns[column] ?? `s.${column}`} AS ${column}`).join(', ')}
      FROM ${index.sql}
      JOIN (${access.source.sql}) AS submission ON ${currentServiceRequestIndexRow('s')}
      ${projectedTable ? 'JOIN pg_temp.?? AS doc ON doc.object_id = s.object_id AND doc.source_updated_at = submission.source_updated_at' : ''}
      WHERE s.object_type = '${SERVICE_REQUEST_SEARCH_TYPE}'
    ) s`,
    bindings: [...index.bindings, ...index.bindings, ...access.source.bindings, ...(projectedTable ? [projectedTable] : [])],
  };
}
