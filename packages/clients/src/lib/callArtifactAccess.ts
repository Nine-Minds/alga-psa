import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { hasMspPermission } from './authHelpers';

/**
 * Legacy merges moved interactions without updating the call ledger. Follow
 * the merge chain to its active client; a cycle or archived end returns null.
 * Separate lookups, because Citus refuses a correlated recursive CTE.
 */
async function currentClientId(trx: Knex.Transaction, tenant: string, matchedClientId: string | null) {
  const visited = new Set<string>();
  for (let clientId = matchedClientId; clientId && !visited.has(clientId);) {
    visited.add(clientId);
    const client = await tenantDb(trx, tenant).table('clients').where({ client_id: clientId })
      .first('is_inactive', 'merged_into_client_id');
    if (!client) return null;
    if (!client.merged_into_client_id) return client.is_inactive ? null : clientId;
    if (!client.is_inactive) return null;
    clientId = client.merged_into_client_id;
  }
  return null;
}

/** Shared by the interaction drawer and the session-authenticated audio route. */
export async function readableCallArtifacts(
  trx: Knex.Transaction, tenant: string, user: IUserWithRoles,
  filter: { interactionId: string } | { artifactId: string } | { transcriptId: string },
) {
  const { resolveNarrowedReadScope, applyReadScope } = await import('@alga-psa/authorization/readScope');
  const scope = await resolveNarrowedReadScope(trx, { tenant, user, resourceType: 'interaction' });
  const db = tenantDb(trx, tenant);
  const query = db.table('telephony_call_artifacts as artifact');
  db.tenantJoin(query, 'telephony_call_records as call', 'artifact.call_record_id', 'call.call_record_id');
  db.tenantJoin(query, 'interactions as i', 'call.interaction_id', 'i.interaction_id');
  if (scope) {
    if (scope.bundleRules.some(rule => rule.redactedFields?.length || rule.constraintKey === 'hide_sensitive_fields')) return [];
    const { createInteractionRelationshipSqlAdapter } = await import('@alga-psa/authorization/clientScopeSqlAdapters');
    applyReadScope(query, scope, { resourceType: 'interaction', adapter: createInteractionRelationshipSqlAdapter('i') });
  }
  if ('interactionId' in filter) query.where('call.interaction_id', filter.interactionId);
  if ('artifactId' in filter) query.where('artifact.artifact_id', filter.artifactId).whereIn('artifact.artifact_type', ['recording', 'voicemail']);
  if ('transcriptId' in filter) query.where('artifact.document_id', filter.transcriptId).where('artifact.artifact_type', 'transcript');

  const candidates = await query.orderBy('artifact.created_date_time', 'asc').select(
    'artifact.artifact_id', 'artifact.artifact_type', 'artifact.document_id', 'artifact.file_id', 'artifact.created_date_time',
    'call.provider', 'call.matched_client_id', 'i.client_id',
  );
  const rows: typeof candidates = [];
  const callInteractionClients = new Map<string, string>();
  for (const { provider, matched_client_id, client_id, ...row } of candidates) {
    // Zoom voicemail stays with the client it was left for. Media from other
    // providers follows the interaction when a technician corrects its client.
    if (provider === 'zoom-phone' && (!client_id
      || (matched_client_id !== client_id && await currentClientId(trx, tenant, matched_client_id) !== client_id))) continue;
    if (provider === 'zoom-phone') callInteractionClients.set(row.artifact_id, client_id);
    rows.push(row);
  }
  const canReadDocuments = rows.some(row => row.document_id) && await hasMspPermission(user, 'document', 'read', trx);
  const readable: Array<{
    artifact_id: string;
    artifact_type: 'recording' | 'transcript' | 'voicemail';
    file_id: string | null;
    document_id: string | null;
    created_date_time: Date | string | null;
    documentName: string | null;
  }> = [];
  for (const row of rows) {
    // Only bare recordings have no document policy. A missing voicemail
    // document must never turn its stored file into a bare recording.
    if (!row.document_id) {
      if (row.artifact_type === 'recording') readable.push({ ...row, documentName: null });
      continue;
    }
    if (!canReadDocuments) continue;
    const { getAuthorizedDocumentById } = await import('@alga-psa/shared/lib/documentAccess');
    const { isDocumentFieldRedacted } = await import('@alga-psa/shared/lib/documentAuthorization');
    const { resolveMeetingDocumentBrowserActor } = await import('@alga-psa/auth/lib/meetingDocumentActor');
    const document = await getAuthorizedDocumentById(trx, tenant, user, row.document_id,
      () => resolveMeetingDocumentBrowserActor(user, tenant), callInteractionClients.get(row.artifact_id));
    if (!document || isDocumentFieldRedacted(document, 'content')) continue;
    if (row.file_id && document.file_id !== row.file_id) continue;
    readable.push({ ...row, documentName: document.document_name });
  }
  return readable;
}
