import logger from '@alga-psa/core/logger';
import { runWithTenant } from '@alga-psa/db';
import type { CanonicalCallRecord } from '@alga-psa/telephony/types';
import { runTelephonyAutoTicketTail } from './telephonyPostIngest';
import { telephonyAutoTicketDeps } from './telephonyAutoTicketPolicy';

export interface TelephonyCanonicalCallJobData extends Record<string, unknown> {
  tenantId: string;
  record: CanonicalCallRecord;
}

const isEnterpriseEdition =
  (process.env.EDITION ?? '').toLowerCase() === 'ee' ||
  (process.env.EDITION ?? '').toLowerCase() === 'enterprise' ||
  (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise';

/** The contact the PBX lookup already resolved (3CX echoes EntityId/EntityType back). */
function preferredContactFromRaw(raw: Record<string, unknown>): string | null {
  if (raw.entityType !== 'contact') return null;
  return typeof raw.entityId === 'string' && raw.entityId.trim() !== '' ? raw.entityId : null;
}

/**
 * Provider-agnostic ingestion for adapters that already hand us the canonical
 * record (3CX's server-side ReportCall). Mirrors the Teams notification
 * handler's ingest → shared auto-ticket tail, minus the Graph CDR fetch and the
 * Teams-only artifact poll.
 */
export async function processTelephonyCanonicalCall(
  data: TelephonyCanonicalCallJobData,
): Promise<void> {
  if (!isEnterpriseEdition) {
    logger.info('[Telephony] Skipping canonical call outside Enterprise Edition', {
      tenantId: data.tenantId,
    });
    return;
  }

  await runWithTenant(data.tenantId, async () => {
    const isZoom = data.record.provider === 'zoom-phone';
    const zoom = isZoom ? await (await import('./zoomPhoneArtifacts')).activeZoomProvider(data.tenantId) : null;
    if (isZoom && !zoom) return;
    const telephony = await import('@alga-psa/telephony');
    const raw = data.record.raw ?? {};
    const preferredContactId = preferredContactFromRaw(raw);
    const outcome = await telephony.ingestCanonicalCall({
      tenantId: data.tenantId,
      call: data.record,
      ...(preferredContactId ? { preferredContactId } : {}),
    });
    logger.info('[Telephony] Canonical call processed', {
      tenantId: data.tenantId,
      provider: data.record.provider,
      providerCallId: data.record.providerCallId,
      outcome: outcome.status,
    });

    if (outcome.status !== 'ingested') {
      return;
    }

    // Media may have arrived before the first matchable number.
    if (zoom?.row.voicemail_create_tickets && (outcome.matchStatus === 'matched' || outcome.matchStatus === 'resolved')) {
      await (await import('./zoomPhoneArtifacts')).applyZoomVoicemailPolicy(data.tenantId, outcome.callRecordId);
    }

    const transcription = typeof raw.transcription === 'string' ? raw.transcription.trim() : '';
    if (transcription) {
      // Best-effort: a transcript filing failure must not lose the call or its ticket.
      try {
        await telephony.attachProvidedTranscript({
          tenantId: data.tenantId,
          callRecordId: outcome.callRecordId,
          transcription,
          summary: typeof raw.summary === 'string' ? raw.summary : null,
        });
      } catch (error) {
        logger.warn('[Telephony] Failed to attach the provided call transcript', {
          tenantId: data.tenantId,
          callRecordId: outcome.callRecordId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // The auto-ticket policy lives on the provider's own row, so each adapter
    // that ingests through this handler reads its own toggle.
    await runTelephonyAutoTicketTail(
      data.tenantId,
      outcome,
      telephonyAutoTicketDeps(data.tenantId, data.record.provider),
      data.record.direction,
    );
  });
}
