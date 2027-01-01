import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { CallArtifactProviderFetcher, CaptureCallArtifactsDependencies } from '@alga-psa/telephony';

export async function activeZoomProvider(tenantId: string) {
  const { getTelephonyProviderAvailability } = await import('@alga-psa/integrations/lib/telephonyAvailability');
  if (!(await getTelephonyProviderAvailability('zoom-phone', { tenantId })).enabled) return null;
  const zoom = await import('@alga-psa/ee-zoom-phone');
  const loaded = await zoom.zoomProvider(tenantId);
  return loaded?.row.status === 'active' ? loaded : null;
}

// Zoom pushes individual URLs. Pending artifact rows let the existing sweep
// recover failed downloads without polling the API for every completed call.
export const fetchZoomArtifacts: CallArtifactProviderFetcher = async ({ tenantId, pointer }) => {
  if (!pointer?.content_url || !await activeZoomProvider(tenantId)) return { status: 'unsupported' };
  const transcript = pointer.artifact_type === 'transcript';
  const zoom = await import('@alga-psa/ee-zoom-phone');
  return { status: 'fetched', artifacts: [{
    artifactType: pointer.artifact_type,
    providerArtifactId: pointer.provider_artifact_id,
    contentUrl: pointer.content_url,
    createdDateTime: pointer.created_date_time ? new Date(pointer.created_date_time).toISOString() : null,
    transcriptContent: transcript
      ? zoom.zoomTranscriptText((await (await zoom.zoomClient(tenantId)).download(pointer.content_url)).toString('utf8'))
      : undefined,
  }] };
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

export function permanentZoomFailure(error: unknown) {
  return error instanceof Error && 'reason' in error && error.reason === 'fileTooLarge'
    ? 'The file is larger than the 200 MB limit for call audio.' : null;
}

// Media whose call leg never completes. It holds download URLs and transcript
// text, so it must not be kept. tenantsWithPendingCallArtifacts uses the same age.
export async function purgeZoomPendingMedia(tenantId: string) {
  const { knex } = await createTenantKnex(tenantId);
  await tenantDb(knex, tenantId).table('zoom_phone_pending_media')
    .where('created_at', '<', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)).delete();
}

const retryDelayMs = 5 * 60 * 1000;

// Ticket work survives download settlement and has its own batch limit.
// Advance each attempt before filing so a failing call cannot starve others.
export async function retryZoomVoicemailTickets(tenantId: string) {
  const { knex } = await createTenantKnex(tenantId);
  const records = () => tenantDb(knex, tenantId).table('telephony_call_records')
    .where({ provider: 'zoom-phone' }).where('voicemail_ticket_due_at', '<=', new Date());
  const pending = await records().orderBy('voicemail_ticket_due_at').limit(50).select('call_record_id');
  for (const { call_record_id } of pending) {
    try {
      const claimed = await records().where({ call_record_id })
        .update({ voicemail_ticket_due_at: new Date(Date.now() + retryDelayMs) });
      if (!claimed) continue;
      await applyZoomVoicemailPolicy(tenantId, call_record_id, true);
    } catch (error) {
      logger.warn('[Telephony] Voicemail ticket filing failed', {
        tenantId, callRecordId: call_record_id, error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export async function applyZoomVoicemailPolicy(tenantId: string, callRecordId: string, retry = false) {
  const provider = await activeZoomProvider(tenantId);
  const enabled = provider?.row.voicemail_create_tickets;
  if (!enabled && !retry) return;
  const { knex } = await createTenantKnex(tenantId);
  const key = { call_record_id: callRecordId };
  const audioKey = { ...key, artifact_type: 'voicemail' };
  if (!retry && !await tenantDb(knex, tenantId).table('telephony_call_artifacts')
    .where(audioKey).whereNotNull('document_id').first('artifact_id')) return;

  const teams = await import('@alga-psa/ee-microsoft-teams/lib');
  const defaults = enabled ? await teams.getTeamsTicketCreationDefaults({ tenantId }) : null;
  const priorityId = defaults?.boardId ? await teams.resolveDefaultPriorityIdForBoard(tenantId, defaults.boardId) : null;
  const { autoCreateTicketForCall } = await import('@alga-psa/telephony');

  // Serialize clearing the due time with new audio/transcript deliveries.
  await withTransaction(knex, async trx => {
    const db = tenantDb(trx, tenantId);
    const call = await db.table('telephony_call_records').where(key).forUpdate().first('voicemail_ticket_due_at');
    if (!call || (retry && !call.voicemail_ticket_due_at)) return;
    let needsDefaults = false;
    if (defaults) {
      const audio = await db.table('telephony_call_artifacts').where(audioKey).whereNotNull('document_id');
      for (const row of audio) {
        const outcome = await autoCreateTicketForCall({
          tenantId, callRecordId, knex: trx, defaults: { ...defaults, priorityId }, voicemailArtifactId: row.provider_artifact_id,
        });
        if (outcome.status === 'skipped' && (outcome.reason === 'no_defaults' || outcome.reason === 'claimed')) needsDefaults = true;
      }
    }
    if (call.voicemail_ticket_due_at) {
      await db.table('telephony_call_records').where(key)
        .update({ voicemail_ticket_due_at: needsDefaults ? new Date(Date.now() + retryDelayMs) : null });
    }
  });
}
