import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { hasMspPermission } from './authHelpers';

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
  // Zoom voicemail stays with the client it was left for. Media from other
  // providers follows the interaction when a technician corrects its client.
  // Legacy merges moved interactions without updating the call ledger.
  // Follow only same-tenant tombstones to their active terminal client.
  // UNION deduplicates visited nodes so a cycle fails closed.
  query.whereRaw(`(call.provider <> 'zoom-phone' OR call.matched_client_id = i.client_id OR EXISTS (
    WITH RECURSIVE owners AS (
      SELECT client_id, merged_into_client_id, is_inactive
      FROM clients WHERE tenant = call.tenant AND client_id = call.matched_client_id
      UNION
      SELECT c.client_id, c.merged_into_client_id, c.is_inactive
      FROM owners o JOIN clients c ON c.tenant = call.tenant AND c.client_id = o.merged_into_client_id
      WHERE o.is_inactive IS TRUE
    )
    SELECT 1 FROM owners
    WHERE client_id = i.client_id AND merged_into_client_id IS NULL AND is_inactive IS NOT TRUE
  ))`);
  if (scope) {
    if (scope.bundleRules.some(rule => rule.redactedFields?.length || rule.constraintKey === 'hide_sensitive_fields')) return [];
    const { createInteractionRelationshipSqlAdapter } = await import('@alga-psa/authorization/clientScopeSqlAdapters');
    applyReadScope(query, scope, { resourceType: 'interaction', adapter: createInteractionRelationshipSqlAdapter('i') });
  }
  if ('interactionId' in filter) query.where('call.interaction_id', filter.interactionId);
  if ('artifactId' in filter) query.where('artifact.artifact_id', filter.artifactId).whereIn('artifact.artifact_type', ['recording', 'voicemail']);
  if ('transcriptId' in filter) query.where('artifact.document_id', filter.transcriptId).where('artifact.artifact_type', 'transcript');

  const rows = await query.orderBy('artifact.created_date_time', 'asc').select(
    'artifact.artifact_id', 'artifact.artifact_type', 'artifact.document_id', 'artifact.file_id', 'artifact.created_date_time',
  );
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
      () => resolveMeetingDocumentBrowserActor(user, tenant));
    if (!document || isDocumentFieldRedacted(document, 'content')) continue;
    if (row.file_id && document.file_id !== row.file_id) continue;
    readable.push({ ...row, documentName: document.document_name });
  }
  return readable;
}
