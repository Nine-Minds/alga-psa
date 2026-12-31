import type { CanonicalCallRecord, IncomingCallEventKind } from '@alga-psa/telephony/types';
import type { ZoomEvent } from './webhook';

export interface ZoomElement {
  id?: string;
  call_id?: string;
  call_element_id?: string;
  direction?: string;
  connect_type?: string;
  result?: string;
  caller_number?: string;
  callee_number?: string;
  // Media events send 1 (internal) or 2 (external). Call elements send a name.
  caller_number_type?: number | string;
  callee_number_type?: number | string;
  caller_did_number?: string;
  callee_did_number?: string;
  caller_ext_number?: string;
  callee_ext_number?: string;
  start_time?: string;
  end_time?: string;
  date_time?: string;
  duration?: number;
  talk_time?: number;
  download_url?: string;
  transcript_download_url?: string;
  transcription?: { content?: string };
  caller?: { phone_number?: string; name?: string };
  callee?: { phone_number?: string; extension_number?: number | string };
}

export function zoomElements(event: ZoomEvent): ZoomElement[] {
  const object = event.payload.object;
  if (!object) return [];
  const batch = object.call_elements ?? object.recordings;
  return Array.isArray(batch) ? batch : [object];
}

function date(value?: string) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

// Zoom call element results, including older webhook spellings.
const missedResults = new Set([
  'voicemail', 'hang_up', 'canceled', 'call_failed', 'unconnected', 'rejected', 'busy',
  'ring_timeout', 'overflowed', 'no_answer', 'invalid_key', 'invalid_operation',
  'abandoned', 'system_blocked', 'service_unavailable',
  'missed', 'unanswered', 'cancelled', 'noanswer', 'voice_mail',
]);

// Colleague-to-colleague traffic has no client to journal against. Media
// events carry no connect_type, so they are judged by their number types.
export function isInternalZoomCall(event: string, element: ZoomElement): boolean {
  const parties = event.startsWith('phone.voicemail_')
    ? [element.caller_number_type] : [element.caller_number_type, element.callee_number_type];
  const types = parties.map(Number);
  if (types.every(Number.isFinite)) return types.every(type => type === 1);
  return element.connect_type?.trim().toLowerCase() === 'internal';
}

export function mapZoomCall(event: string, element: ZoomElement, extensions: Record<string, string>, eventTimestamp?: number): CanonicalCallRecord {
  if (!element.call_id) throw new Error('Missing Zoom call ID');
  const outbound = element.direction === 'outbound' || (!element.direction && event.startsWith('phone.caller_'));
  const voicemail = event.startsWith('phone.voicemail_');
  const provisional = !event.endsWith('_call_element_completed');
  const missed = voicemail || missedResults.has(element.result?.trim().toLowerCase().replace(/[ -]/g, '_') ?? '');
  const extension = outbound ? element.caller_ext_number : element.callee_ext_number ?? element.callee?.extension_number;
  const startedAt = date(element.start_time || element.date_time);
  const endedAt = date(element.end_time);
  const elapsed = startedAt && endedAt ? (Date.parse(endedAt) - Date.parse(startedAt)) / 1000 : null;
  const duration = elapsed ?? element.duration ?? element.talk_time;
  return {
    provider: 'zoom-phone',
    providerCallId: element.call_id,
    direction: outbound ? 'outbound' : missed ? 'missed' : 'inbound',
    callerNumber: { raw: element.caller_did_number || element.caller_number || element.caller?.phone_number || element.caller_ext_number || null },
    calleeNumber: { raw: element.callee_did_number || element.callee_number || element.callee?.phone_number || element.callee_ext_number || null },
    organizerUserId: extension ? extensions[extension] ?? null : null,
    startedAt, endedAt,
    durationSeconds: duration == null ? null : Math.max(0, Math.round(duration)),
    modality: 'audio',
    raw: {
      eventTimestamp, result: element.result, talkTimeSeconds: element.talk_time, provisional,
      // A recording or voicemail ID identifies media, never the originating leg.
      callElementId: element.call_element_id ?? (provisional ? undefined : element.id),
      ...(provisional && element.id && { mediaArtifactId: voicemail ? `voicemail:${element.id}` : element.id }),
    },
  };
}

// Recording transcripts download as JSON, one timeline entry per phrase.
// https://developers.zoom.us/docs/api/phone/ (phone/recording_transcript/download)
export function zoomTranscriptText(body: string): string {
  const { timeline } = JSON.parse(body) as { timeline?: { text?: string; ts?: string; userId?: string }[] };
  if (!Array.isArray(timeline)) throw new Error('Unrecognized Zoom transcript');
  return timeline.filter(entry => entry.text?.trim()).map(({ text, ts, userId }) =>
    `${ts ? `[${ts.slice(0, 8)}] ` : ''}${userId ? `${userId}: ` : ''}${text!.trim()}`).join('\n');
}

const liveEvents: Record<string, IncomingCallEventKind> = {
  'phone.callee_ringing': 'ringing',
  'phone.callee_answered': 'connected',
  'phone.callee_ended': 'ended',
  'phone.callee_missed': 'ended',
};

export function zoomLiveEvent(event: ZoomEvent, element: ZoomElement) {
  const kind = liveEvents[event.event];
  const dn = String(element.callee?.extension_number ?? element.callee_ext_number ?? '');
  if (!kind || !element.call_id || !dn) return null;
  return {
    kind, dn, callId: element.call_id, participantId: `${element.call_id}:${dn}`,
    partyCallerId: element.caller?.phone_number ?? element.caller_number,
    partyCallerName: element.caller?.name,
    at: new Date(event.event_ts ?? Date.now()).toISOString(),
  };
}
