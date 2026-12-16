import type { CanonicalCallRecord, IncomingCallEventKind } from '@alga-psa/telephony/types';
import type { ZoomEvent } from './webhook';

export interface ZoomElement {
  id?: string;
  call_id?: string;
  call_element_id?: string;
  direction?: string;
  result?: string;
  caller_number?: string;
  callee_number?: string;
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

export function mapZoomCall(event: string, element: ZoomElement, extensions: Record<string, string>, eventTimestamp?: number): CanonicalCallRecord {
  if (!element.call_id) throw new Error('Missing Zoom call ID');
  const outbound = element.direction === 'outbound' || (!element.direction && event.startsWith('phone.caller_'));
  const missed = event.startsWith('phone.voicemail_') || /missed|ring_timeout|unconnected|call_failed|no.?answer|unanswered|voice.?mail|rejected|busy|abandoned|cancel/i.test(element.result ?? '');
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
      eventTimestamp, callElementId: element.call_element_id ?? element.id, result: element.result, talkTimeSeconds: element.talk_time,
      provisional: !event.endsWith('_call_element_completed'),
    },
  };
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
