import { createTenantKnex, tenantDb } from '@alga-psa/db';
import type { CallArtifactProviderFetcher, CaptureCallArtifactsDependencies } from '@alga-psa/telephony';
import type { CallArtifactPayload, TelephonyCallArtifactRow } from '@alga-psa/telephony/types';

export async function activeZoomProvider(tenantId: string) {
  const { getTelephonyProviderAvailability } = await import('@alga-psa/integrations/lib/telephonyAvailability');
  if (!(await getTelephonyProviderAvailability('zoom-phone', { tenantId })).enabled) return null;
  const zoom = await import('@alga-psa/ee-zoom-phone');
  const loaded = await zoom.zoomProvider(tenantId);
  return loaded?.row.status === 'active' ? loaded : null;
}

// Zoom pushes individual URLs. Pending artifact rows let the existing sweep
// recover failed downloads without polling the API for every completed call.
export const fetchZoomArtifacts: CallArtifactProviderFetcher = async ({ tenantId, call }) => {
  const { knex } = await createTenantKnex(tenantId);
  const rows: TelephonyCallArtifactRow[] = await tenantDb(knex, tenantId).table('telephony_call_artifacts')
    .where({ call_record_id: call.call_record_id }).whereNotNull('content_url');
  const pending = rows.filter(row => !row.document_id && !row.file_id);
  if (!pending.length || !await activeZoomProvider(tenantId)) return { status: 'unsupported' };
  const zoom = await import('@alga-psa/ee-zoom-phone');
  const client = await zoom.zoomClient(tenantId);
  const artifacts: CallArtifactPayload[] = [];
  for (const row of pending) {
    const transcript = row.artifact_type === 'transcript';
    artifacts.push({
      artifactType: row.artifact_type,
      providerArtifactId: row.provider_artifact_id,
      contentUrl: row.content_url,
      createdDateTime: row.created_date_time ? new Date(row.created_date_time).toISOString() : null,
      transcriptContent: transcript ? (await client.download(row.content_url!)).toString('utf8') : undefined,
    });
  }
  return { status: 'fetched', artifacts };
};

export const downloadZoomAudio: NonNullable<CaptureCallArtifactsDependencies['downloadRecording']> =
  async ({ tenantId, call, artifact, actorUserId }) => {
    const zoom = await import('@alga-psa/ee-zoom-phone');
    const bytes = await (await zoom.zoomClient(tenantId)).download(artifact.contentUrl!);
    const { StorageService } = await import('@alga-psa/storage/StorageService');
    const wav = bytes.toString('ascii', 0, 4) === 'RIFF';
    const m4a = bytes.toString('ascii', 4, 8) === 'ftyp';
    const extension = wav ? 'wav' : m4a ? 'm4a' : 'mp3';
    const file = await StorageService.uploadFile(tenantId, bytes,
      `${artifact.artifactType}-${call.call_record_id}.${extension}`, {
        mime_type: wav ? 'audio/wav' : m4a ? 'audio/mp4' : 'audio/mpeg',
        uploaded_by_id: actorUserId,
        origin: 'system-artifact',
        metadata: { source: 'zoom_phone', call_record_id: call.call_record_id, provider_artifact_id: artifact.providerArtifactId },
      });
    return file.file_id;
  };

export async function applyZoomVoicemailPolicy(tenantId: string, callRecordId: string) {
  const provider = await activeZoomProvider(tenantId);
  if (!provider?.row.voicemail_create_tickets) return;
  const { knex } = await createTenantKnex(tenantId);
  const audio = await tenantDb(knex, tenantId).table('telephony_call_artifacts')
    .where({ call_record_id: callRecordId, artifact_type: 'voicemail' }).whereNotNull('document_id');
  if (!audio.length) return;
  const teams = await import('@alga-psa/ee-microsoft-teams/lib');
  const defaults = await teams.getTeamsTicketCreationDefaults({ tenantId });
  const priorityId = defaults.boardId ? await teams.resolveDefaultPriorityIdForBoard(tenantId, defaults.boardId) : null;
  const { autoCreateTicketForCall } = await import('@alga-psa/telephony');
  for (const row of audio) {
    await autoCreateTicketForCall({
      tenantId, callRecordId, defaults: { ...defaults, priorityId }, voicemailArtifactId: row.provider_artifact_id,
    });
  }
}
