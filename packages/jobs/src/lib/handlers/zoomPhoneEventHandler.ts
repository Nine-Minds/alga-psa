import { createTenantKnex, runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import { broadcastTelephonyIncomingCall } from '@alga-psa/notifications/realtime/internalNotificationBroadcaster';
import type { ZoomElement, ZoomEvent } from '@alga-psa/ee-zoom-phone';
import { buildIncomingCallPayload, createIncomingCallLookups } from './threecxCallEventHandler';
import { processTelephonyCanonicalCall } from './telephonyCanonicalCallHandler';
import { captureTelephonyCallArtifacts } from './telephonyCallArtifactHandler';
import { activeZoomProvider, applyZoomVoicemailPolicy } from './zoomPhoneArtifacts';

export const ZOOM_PHONE_EVENT_JOB = 'process-zoom-phone-event';
export const ZOOM_EXTENSION_REFRESH_JOB = 'refresh-zoom-phone-extensions';

export interface ZoomPhoneEventJobData extends Record<string, unknown> {
  tenantId: string;
  event: ZoomEvent;
}

export async function refreshZoomPhoneExtensions(tenantId: string) {
  await runWithTenant(tenantId, async () => {
    if (!await activeZoomProvider(tenantId)) return;
    const zoom = await import('@alga-psa/ee-zoom-phone');
    await zoom.refreshZoomExtensions(tenantId);
  });
}

export async function processZoomPhoneEvent({ tenantId, event }: ZoomPhoneEventJobData) {
  await runWithTenant(tenantId, async () => {
    const provider = await activeZoomProvider(tenantId);
    if (!provider || provider.config.account_id !== event.payload.account_id) return;
    const zoom = await import('@alga-psa/ee-zoom-phone');
    const { extensions } = provider.config;
    for (const element of zoom.zoomElements(event)) {
      const live = zoom.zoomLiveEvent(event, element);
      if (live) {
        const userId = extensions[live.dn];
        if (!userId) continue;
        const { knex } = await createTenantKnex(tenantId);
        const telephony = await import('@alga-psa/telephony');
        const defaultCountryCode = live.kind === 'ringing' ? await telephony.resolveTenantPhoneCountryCode(knex, tenantId) : null;
        const lookups = createIncomingCallLookups({ knex, tenantId, defaultCountryCode, matchCallParty: telephony.matchCallParty });
        if (live.kind === 'ringing') {
          // Extension mappings are cached. Recheck the account and its current
          // MSP permissions before even matching the number against the CRM.
          const recipient = await tenantDb(knex, tenantId).table('users')
            .where({ user_id: userId, user_type: 'internal', is_inactive: false })
            .first('tenant', 'user_id', 'user_type');
          if (!recipient) continue;
          const { checkMultiplePermissions } = await import('@alga-psa/auth/rbac');
          const permissions = await checkMultiplePermissions(recipient,
            ['contact', 'client', 'ticket', 'interaction'].map(resource => ({ resource, action: 'read' })), knex);
          const canRead = (resource: string) => permissions.some(p => p.resource === resource && p.granted);
          if (!canRead('contact') || !canRead('client')) {
            lookups.matchCallParty = async () => ({ status: 'unmatched', contactId: null, clientId: null, candidates: [] });
          }
          if (!canRead('ticket')) lookups.loadOpenTickets = async () => [];
          if (!canRead('interaction')) lookups.loadRecentInteractions = async () => [];
        }
        const message = await buildIncomingCallPayload(live, lookups, defaultCountryCode);
        await broadcastTelephonyIncomingCall(tenantId, userId, { event: message.event, call: { ...message.call } });
      } else if (event.event.endsWith('_call_element_completed')) {
        const detail = !element.call_id && element.call_element_id
          ? await (await zoom.zoomClient(tenantId)).callElement(element.call_element_id) : element;
        await processTelephonyCanonicalCall({ tenantId, record: zoom.mapZoomCall(event.event, detail, extensions) });
      } else if (/^phone\.(voicemail_|recording_)/.test(event.event)) {
        await processArtifact(tenantId, event.event, element, extensions);
      }
    }
  });
}

async function processArtifact(tenantId: string, event: string, element: ZoomElement, extensions: Record<string, string>) {
  const zoom = await import('@alga-psa/ee-zoom-phone');
  const voicemail = event.startsWith('phone.voicemail_');
  const transcript = event.endsWith('_transcript_completed');
  if (!element.id) return;
  const id = element.id;
  if (voicemail && (!element.call_id || (!transcript && !element.download_url))) {
    element = { ...await (await zoom.zoomClient(tenantId)).voicemail(id), ...element };
  }
  if (!element.call_id && element.call_element_id) {
    element = { ...await (await zoom.zoomClient(tenantId)).callElement(element.call_element_id), ...element };
  }
  const { knex } = await createTenantKnex(tenantId);
  const db = tenantDb(knex, tenantId);
  const telephony = await import('@alga-psa/telephony');
  const record = zoom.mapZoomCall(event, element, extensions);
  const existing = await db.table('telephony_call_records')
    .where({ provider: record.provider, provider_call_id: record.providerCallId }).first('call_record_id');
  let callRecordId: string = existing?.call_record_id;
  if (!callRecordId) {
    const outcome = await telephony.ingestCanonicalCall({ tenantId, call: record });
    if (outcome.status !== 'ingested') return;
    callRecordId = outcome.callRecordId;
  }

  const providerArtifactId = voicemail ? `voicemail:${id}` : id;
  if (voicemail && transcript) {
    const transcription = element.transcription?.content;
    if (!transcription?.trim()) return;
    await telephony.attachProvidedTranscript({ tenantId, callRecordId, transcription, providerArtifactId, preservePendingDownloads: true });
  } else {
    const url = transcript ? element.transcript_download_url : element.download_url;
    if (!url) return;
    await withTransaction(knex, async trx => {
      const scoped = tenantDb(trx, tenantId);
      const [artifact] = await scoped.table('telephony_call_artifacts').insert({
        tenant: tenantId, call_record_id: callRecordId, provider_artifact_id: providerArtifactId,
        artifact_type: transcript ? 'transcript' : voicemail ? 'voicemail' : 'recording',
        content_url: url, created_date_time: element.date_time || new Date(),
      }).onConflict(['tenant', 'call_record_id', 'artifact_type', 'provider_artifact_id'])
        .merge(['content_url']).returning(['file_id', 'document_id']);
      // Re-open a settled call for new media or a retry with a fresh URL.
      if (!artifact.file_id && !artifact.document_id) {
        await scoped.table('telephony_call_records').where({ call_record_id: callRecordId })
          .update({ artifact_status: 'pending', last_artifact_fetch_at: null, artifact_fetch_attempts: 0 });
      }
    });
    await captureTelephonyCallArtifacts({ tenantId, callRecordId });
  }
  if (voicemail) await applyZoomVoicemailPolicy(tenantId, callRecordId);
}
