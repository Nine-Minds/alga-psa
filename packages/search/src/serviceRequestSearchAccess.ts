import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { applyServiceRequestVisibilityFilter } from '@alga-psa/authorization/portal/visibility';
import {
  narrowServiceRequestQueryToReadable,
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

/** Match the timestamp precision of the Date passed by the indexer. */
const sourceUpdatedAt = "date_trunc('milliseconds', coalesce(submission.updated_at, submission.created_at))";

export function serviceRequestSearchSource(knex: Knex, tenant: string, clientIds: readonly string[] | null) {
  const query = tenantDb(knex, tenant).table<ServiceRequestSearchSource>('service_request_submissions as submission');
  if (clientIds !== null) query.whereIn('submission.client_id', [...clientIds]);
  return query;
}

export function selectServiceRequestSearchContent(knex: Knex, query: Knex.QueryBuilder<ServiceRequestSearchSource>) {
  return query.select<ServiceRequestSearchSource[]>(
    'submission.submission_id', 'submission.client_id', 'submission.contact_id',
    'submission.submitted_by_user_id', 'submission.requester_user_id',
    'submission.request_name', 'submission.submitted_payload',
    knex.raw(`${sourceUpdatedAt} AS source_updated_at`),
    knex.raw("'/msp/service-requests/' || submission.submission_id::text AS url"),
  );
}

export function currentServiceRequestIndexRow(index: string) {
  return `${index}.tenant = submission.tenant
      AND ${index}.object_id = submission.submission_id::text
      AND ${index}.client_scope_id = submission.client_id
      AND ${index}.source_updated_at = ${sourceUpdatedAt}`;
}

interface ProjectedDocument {
  object_id: string;
  title: string | null;
  body: string | null;
  url: string;
  source_updated_at: Date;
}

export interface ServiceRequestSearchAccess {
  predicate: SqlFragment;
  documents: ProjectedDocument[];
}

export async function prepareServiceRequestSearchAccess(
  knex: Knex,
  scope: ServiceRequestReadScope,
  clientIds: readonly string[] | null,
): Promise<ServiceRequestSearchAccess> {
  const source = serviceRequestSearchSource(knex, scope.tenant, clientIds);
  if (scope.contactVisibility === null) return { predicate: { sql: 'FALSE', bindings: [] }, documents: [] };

  if (!serviceRequestHasRowPolicies(scope)) {
    await narrowServiceRequestQueryToReadable(knex, scope, source);
  } else if (scope.contactVisibility) {
    applyServiceRequestVisibilityFilter(source, scope.contactVisibility, {
      clientColumn: 'submission.client_id',
      contactColumn: 'submission.contact_id',
    });
  }

  // Carry the current-source predicate into the match statement too. Both
  // existence checks join the distributed tenant keys and bind the tenant.
  const readable = source.clone().select(knex.raw('1')).whereRaw(currentServiceRequestIndexRow('s')).toSQL();
  const index = tenantDb(knex, scope.tenant).table('app_search_index as i').select(knex.raw('1'))
    .where('i.object_type', SERVICE_REQUEST_SEARCH_TYPE).whereRaw(currentServiceRequestIndexRow('i'));
  const rows = await selectServiceRequestSearchContent(knex, source).whereExists(index);
  const projected = await projectReadableServiceRequestRows(knex, scope, rows);
  const documents = projected.flatMap(row => {
    if (!row.url || !row.source_updated_at) return [];
    return [{
      object_id: row.submission_id,
      title: row.request_name ?? null,
      body: flattenJsonbPayload(row.submitted_payload) || null,
      url: row.url,
      source_updated_at: row.source_updated_at,
    }];
  });
  return { predicate: { sql: `EXISTS (${readable.sql})`, bindings: readable.bindings as Knex.RawBinding[] }, documents };
}

const INDEX_COLUMNS = [
  'tenant', 'object_type', 'object_id', 'parent_type', 'parent_id', 'title', 'subtitle', 'body',
  'url', 'metadata', 'visible_to_user_ids', 'visible_to_roles', 'is_internal_only', 'is_private',
  'client_scope_id', 'required_permission', 'search_vector', 'source_updated_at',
];

/** Keep index ACL hints and rebuild submission text, links and vectors from the permitted live projection. */
export function projectServiceRequestSearchIndex(index: SqlFragment, documents: ProjectedDocument[]): SqlFragment {
  const projectedColumns: Record<string, string> = {
    title: 'doc.title',
    body: 'doc.body',
    url: 'doc.url',
    subtitle: 'NULL::text',
    parent_type: 'NULL::text',
    parent_id: 'NULL::text',
    metadata: "'{}'::jsonb",
    search_vector: "setweight(public.process_large_lexemes(coalesce(doc.title, '')), 'A') || setweight(public.process_large_lexemes(coalesce(doc.body, '')), 'C')",
  };
  return {
    sql: `(
      SELECT ${INDEX_COLUMNS.map(column => `s.${column}`).join(', ')}
      FROM ${index.sql}
      WHERE s.object_type <> '${SERVICE_REQUEST_SEARCH_TYPE}'
      UNION ALL
      SELECT ${INDEX_COLUMNS.map(column => `${projectedColumns[column] ?? `s.${column}`} AS ${column}`).join(', ')}
      FROM ${index.sql}
      JOIN jsonb_to_recordset(?::jsonb) AS doc(object_id text, title text, body text, url text, source_updated_at timestamptz)
        ON doc.object_id = s.object_id AND doc.source_updated_at = s.source_updated_at
      WHERE s.object_type = '${SERVICE_REQUEST_SEARCH_TYPE}'
    ) s`,
    bindings: [...index.bindings, ...index.bindings, JSON.stringify(documents)],
  };
}
