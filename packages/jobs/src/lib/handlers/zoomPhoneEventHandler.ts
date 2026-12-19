import { createTenantKnex, runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import { broadcastIncomingCallForUser } from './incomingCallBroadcast';
import type { ZoomElement, ZoomEvent } from '@alga-psa/ee-zoom-phone';
import { createIncomingCallLookups } from '@alga-psa/telephony/services/incomingCallPayload';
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
    const elements = zoom.zoomElements(event);
    if (/^phone\.(voicemail_|recording_)/.test(event.event)) {
      // Commit all pointers before attempting any download. Report errors to
      // the job runner only after giving every item a chance to persist.
      const calls = new Set<string>();
      let failure: unknown;
      for (const element of elements) {
        try {
          const id = await persistArtifact(tenantId, provider.config.account_id, event.event, element, extensions);
          if (id) calls.add(id);
        } catch (error) {
          failure ??= error;
        }
      }
      for (const callRecordId of calls) {
        try {
          await captureTelephonyCallArtifacts({ tenantId, callRecordId });
        } catch (error) {
          failure ??= error;
        }
        try {
          await applyZoomVoicemailPolicy(tenantId, callRecordId);
        } catch (error) {
          failure ??= error;
        }
      }
      if (failure) throw failure;
      return;
    }
    for (const element of elements) {
      const live = zoom.zoomLiveEvent(event, element);
      if (live) {
        const userId = extensions[live.dn];
        if (!userId) continue;
        const { knex } = await createTenantKnex(tenantId);
        await broadcastIncomingCallForUser({
          knex, tenantId, userId, event: { ...live, provider: 'zoom-phone' }, recipientLookups,
        });
      } else if (event.event.endsWith('_call_element_completed')) {
        const detail = !element.call_id && element.call_element_id
          ? await (await zoom.zoomClient(tenantId)).callElement(element.call_element_id) : element;
        if (zoom.isInternalZoomCall(event.event, detail)) {
          await dropInternalLeg(tenantId, provider.config.account_id, detail);
          continue;
        }
        const record = zoom.mapZoomCall(event.event, detail, extensions, event.event_ts);
        await processTelephonyCanonicalCall({ tenantId, record });
        const leg = record.raw?.callElementId;
        if (typeof leg !== 'string') continue;
        const { knex } = await createTenantKnex(tenantId);
        const account = provider.config.account_id;
        const waiting = await tenantDb(knex, tenantId).table('zoom_phone_pending_media')
          .where({ account_id: account, call_id: record.providerCallId, element_id: leg })
          .select('event', 'element');
        let callRecordId: string | undefined;
        for (const item of waiting) {
          const stored = await persistArtifact(tenantId, account, item.event, item.element, extensions, true);
          if (stored) callRecordId = stored;
        }
        if (callRecordId) {
          await captureTelephonyCallArtifacts({ tenantId, callRecordId });
          await applyZoomVoicemailPolicy(tenantId, callRecordId);
        }
      }
    }
  });
}

// A transferred customer call can share its ID with an internal leg. Record
// that leg as finished on the customer's call, so that its media is neither
// kept waiting nor held later. Media only waits while that call row exists.
async function dropInternalLeg(tenantId: string, accountId: string, element: ZoomElement) {
  const leg = element.call_element_id ?? element.id;
  if (!element.call_id || !leg) return;
  const { knex } = await createTenantKnex(tenantId);
  await withTransaction(knex, async trx => {
    const db = tenantDb(trx, tenantId);
    const call = await db.table('telephony_call_records')
      .where({ provider: 'zoom-phone', provider_call_id: element.call_id }).forUpdate().first('call_record_id', 'raw');
    if (!call) return;
    await db.table('zoom_phone_pending_media')
      .where({ account_id: accountId, call_id: element.call_id, element_id: leg }).delete();
    const previous = Array.isArray(call.raw?.previousElementIds) ? call.raw.previousElementIds : [];
    if (leg === call.raw?.callElementId || previous.includes(leg)) return;
    await db.table('telephony_call_records').where({ call_record_id: call.call_record_id })
      .update({ raw: JSON.stringify({ ...call.raw, previousElementIds: [...previous, leg] }) });
  });
}

async function recipientLookups(params: Parameters<typeof createIncomingCallLookups>[0], userId: string) {
  // Extension mappings are cached. Recheck the current MSP account, role
  // permissions and record scopes before exposing any CRM data.
  const { knex, tenantId: tenant } = params;
  const user = await tenantDb(knex, tenant).table('users')
    .where({ user_id: userId, user_type: 'internal', is_inactive: false })
    .first('tenant', 'user_id', 'user_type');
  if (!user) return null;
  const { checkMultiplePermissions } = await import('@alga-psa/auth/rbac');
  const permissions = await checkMultiplePermissions(user,
    ['contact', 'client', 'ticket', 'interaction'].map(resource => ({ resource, action: 'read' })), knex);
  const { RequestLocalAuthorizationCache } = await import('@alga-psa/authorization/kernel');
  const { resolveNarrowedReadScope, applyReadScope } = await import('@alga-psa/authorization/readScope');
  const adapters = await import('@alga-psa/authorization/clientScopeSqlAdapters');
  const requestCache = new RequestLocalAuthorizationCache();
  const scopes = new Map<string, Awaited<ReturnType<typeof resolveNarrowedReadScope>>>();
  for (const { resource, granted } of permissions) {
    if (!granted) continue;
    const scope = await resolveNarrowedReadScope(knex, { tenant, user, resourceType: resource, requestCache });
    // These compact notifications have no field-redaction projection.
    if (!scope?.bundleRules.some(rule => rule.redactedFields?.length || rule.constraintKey === 'hide_sensitive_fields')) {
      scopes.set(resource, scope);
    }
  }
  const lookups = createIncomingCallLookups({
    ...params,
    narrowHistory(query, resourceType) {
      const scope = scopes.get(resourceType);
      if (scope) applyReadScope(query, scope, { resourceType, adapter: resourceType === 'ticket'
        ? adapters.createTicketRelationshipSqlAdapter('t') : adapters.createInteractionRelationshipSqlAdapter('i') });
    },
  });
  const match = lookups.matchCallParty;
  lookups.matchCallParty = async number => {
    const hidden = { status: 'unmatched' as const, contactId: null, clientId: null, candidates: [] };
    if (!scopes.has('contact') || !scopes.has('client')) return hidden;
    const result = await match(number);
    for (const resourceType of ['contact', 'client'] as const) {
      const id = resourceType === 'contact' ? result.contactId : result.clientId;
      const scope = scopes.get(resourceType);
      if (!scope) continue;
      if (result.status === 'ambiguous') return hidden;
      if (!id) continue;
      const query = resourceType === 'contact'
        ? tenantDb(knex, tenant).table('contacts').where({ contact_name_id: id })
        : tenantDb(knex, tenant).table('clients').where({ client_id: id });
      applyReadScope(query, scope, { resourceType, adapter: resourceType === 'contact'
        ? adapters.createContactRelationshipSqlAdapter() : adapters.createClientRelationshipSqlAdapter() });
      if (!await query.first('tenant')) return hidden;
    }
    return result;
  };
  if (!scopes.has('ticket')) lookups.loadOpenTickets = async () => [];
  if (!scopes.has('interaction')) lookups.loadRecentInteractions = async () => [];
  return lookups;
}

async function persistArtifact(
  tenantId: string, accountId: string, event: string, element: ZoomElement, extensions: Record<string, string>,
  deferred = false,
) {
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
  if (zoom.isInternalZoomCall(event, element)) return;
  const { knex } = await createTenantKnex(tenantId);
  const telephony = await import('@alga-psa/telephony');
  if (!element.call_id && !voicemail && transcript) {
    const db = tenantDb(knex, tenantId);
    const recordings = db.table('telephony_call_artifacts as a')
      .where({ 'a.artifact_type': 'recording', 'a.provider_artifact_id': id });
    db.tenantJoin(recordings, 'telephony_call_records as c', 'a.call_record_id', 'c.call_record_id');
    const matches = await recordings.where({ 'c.provider': 'zoom-phone' }).limit(2).select('c.provider_call_id');
    // Retry out-of-order delivery, but never guess between calls.
    if (matches.length !== 1) throw new Error('Zoom transcript requires a unique recording');
    element = { ...element, call_id: matches[0].provider_call_id };
  }
  const record = zoom.mapZoomCall(event, element, extensions);
  const providerArtifactId = voicemail ? `voicemail:${id}` : id;
  const transcription = voicemail && transcript ? element.transcription?.content : undefined;
  const url = transcript ? element.transcript_download_url : element.download_url;
  if (voicemail && transcript ? !transcription?.trim() : !url) return;

  // Keep the attribution check and the receipt under the same call lock.
  return withTransaction(knex, async trx => {
    const outcome = await telephony.ingestCanonicalCall({ tenantId, call: record, knex: trx });
    const scoped = tenantDb(trx, tenantId);
    const pending = {
      account_id: accountId, call_id: record.providerCallId, element_id: element.call_element_id,
      event, media_id: id,
    };
    if (outcome.status !== 'ingested') {
      if (outcome.awaitingElement && pending.element_id && !deferred) {
        // Serialize with completion using the same call lock as ingestion.
        // Pending URLs and text are never exposed as ordinary call artifacts.
        await scoped.table('zoom_phone_pending_media').insert({ tenant: tenantId, ...pending, element })
          .onConflict(['tenant', ...Object.keys(pending)]).merge(['element']);
      }
      return;
    }
    if (deferred) await scoped.table('zoom_phone_pending_media').where(pending).delete();
    const { callRecordId } = outcome;
    if (transcription) {
      await telephony.attachProvidedTranscript({
        tenantId, callRecordId, transcription, providerArtifactId, preservePendingDownloads: true, knex: trx,
      });
    } else {
      const [artifact] = await scoped.table('telephony_call_artifacts').insert({
        tenant: tenantId, call_record_id: callRecordId, provider_artifact_id: providerArtifactId,
        artifact_type: transcript ? 'transcript' : voicemail ? 'voicemail' : 'recording',
        content_url: url, created_date_time: element.date_time || new Date(),
      }).onConflict(['tenant', 'call_record_id', 'artifact_type', 'provider_artifact_id'])
        .merge({
          content_url: trx.raw('excluded.content_url'),
          // Only a fresh URL is worth another try after a permanent failure.
          failure_reason: trx.raw(`CASE WHEN telephony_call_artifacts.content_url = excluded.content_url
            THEN telephony_call_artifacts.failure_reason END`),
        }).returning(['file_id', 'document_id', 'failure_reason']);
      // Re-open a settled call for new media or a retry with a fresh URL.
      if (!artifact.file_id && !artifact.document_id && !artifact.failure_reason) {
        await scoped.table('telephony_call_records').where({ call_record_id: callRecordId })
          .update({ artifact_status: 'pending', last_artifact_fetch_at: null, artifact_fetch_attempts: 0 });
      }
    }
    return callRecordId;
  });
}
