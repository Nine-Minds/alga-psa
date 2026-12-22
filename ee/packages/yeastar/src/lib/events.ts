import type { CallDirection, CanonicalCallRecord } from '@alga-psa/telephony/types';
import {
  userForExtension,
  YEASTAR_PROVIDER,
  type YeastarExtensionMapHolder,
} from './extensionMap';
import { readYeastarNumber } from './numbers';
import { verifyYeastarSignature, yeastarSignature } from './signature';

export { verifyYeastarSignature, yeastarSignature };

/** The two Webhook Event Push events we consume; everything else is ignored. */
export const YEASTAR_EVENT_CALL_STATUS = 30011;
export const YEASTAR_EVENT_CALL_END = 30012;

export interface YeastarEnvelope {
  /** Numeric event id (30011, 30012, …), or null for the test ping. */
  type: number | null;
  /** The PBX serial number the delivery came from. */
  sn: string | null;
  msg: Record<string, unknown> | null;
  /** The PBX's "Test" button sends `{"event":"test", …}` and expects any 2xx. */
  isTest: boolean;
}

function obj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function text(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * Parses one delivery. `msg` arrives as a JSON string on most firmware and as
 * an object on some, and the event id sits under `type` or `event`, so both
 * shapes are accepted rather than guessed at.
 */
export function parseYeastarEnvelope(rawBody: string): YeastarEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const body = obj(parsed);
  if (!body) return null;

  const event = body.event ?? body.type;
  const isTest = typeof event === 'string' && event.trim().toLowerCase() === 'test';

  let msg: Record<string, unknown> | null = null;
  if (typeof body.msg === 'string') {
    try {
      msg = obj(JSON.parse(body.msg));
    } catch {
      msg = null;
    }
  } else {
    msg = obj(body.msg);
  }

  return { type: num(event), sn: text(body.sn), msg, isTest };
}

const MISSED_INBOUND_STATUSES = new Set(['NO ANSWER', 'NOANSWER', 'BUSY', 'VOICEMAIL', 'ABANDONED', 'FAILED']);

function normalizedStatus(msg: Record<string, unknown>): string {
  return (text(msg.status) ?? '').toUpperCase();
}

function normalizedType(msg: Record<string, unknown>): string {
  return (text(msg.type) ?? '').toLowerCase();
}

/**
 * `time_start` carries no offset ("2026-12-05 14:03:21"), so a naive value is
 * read as UTC: nothing in the payload names a zone we could apply instead.
 *
 * That the PBX pushes UTC rather than its own local time is from the vendor
 * docs and is NOT yet confirmed against hardware (see the PRD's open
 * questions). If a real P-Series pushes PBX-local time, call interactions are
 * off by the PBX offset and, past roughly two hours of it, a dialled call
 * falls outside the ±5-minute window resolvePendingCallIntent uses to attach
 * the call to its ticket. Epoch seconds and full ISO strings are also
 * accepted, and both carry their own zone.
 */
export function parseYeastarTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const raw = text(value);
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return parseYeastarTimestamp(Number(raw));

  const naive = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/.exec(raw);
  const candidate = naive ? `${naive[1]}T${naive[2]}${naive[2].length === 5 ? ':00' : ''}Z` : raw;
  const date = new Date(candidate);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export interface MapYeastarCallEndContext {
  /** The extension map, so an outbound call is attributed to the dialing user. */
  config: YeastarExtensionMapHolder;
  defaultCountryCode?: string | null;
}

/**
 * 30012 Call End Details → the vendor-neutral record. Internal calls return
 * null: both parties are extensions, so there is no contact to journal
 * against. An inbound call the PBX ended as NO ANSWER / BUSY / VOICEMAIL /
 * ABANDONED is a missed call.
 */
export function mapYeastarCallEnd(
  msg: Record<string, unknown> | null,
  ctx: MapYeastarCallEndContext,
): CanonicalCallRecord | null {
  if (!msg) return null;
  const callId = text(msg.call_id) ?? text(msg.uid);
  if (!callId) return null;

  const type = normalizedType(msg);
  if (type === 'internal') return null;

  const status = normalizedStatus(msg);
  let direction: CallDirection;
  if (type === 'outbound') {
    direction = 'outbound';
  } else if (type === 'inbound') {
    direction = MISSED_INBOUND_STATUSES.has(status) ? 'missed' : 'inbound';
  } else {
    // An unknown `type` is not worth a guess: the direction drives matching.
    return null;
  }

  const from = text(msg.call_from);
  const to = text(msg.call_to);
  const defaultCountryCode = ctx.defaultCountryCode ?? null;
  const party = (raw: string | null) =>
    raw ? { raw, e164: readYeastarNumber(raw, defaultCountryCode) } : undefined;

  const startedAt = parseYeastarTimestamp(msg.time_start);
  const callDuration = num(msg.call_duration) ?? 0;
  const talkDuration = num(msg.talk_duration) ?? 0;
  const endedAt = startedAt
    ? new Date(new Date(startedAt).getTime() + Math.max(0, callDuration) * 1000).toISOString()
    : null;

  // Outbound calls leave from the caller's own extension, which is what links
  // the call back to the ticket the user dialed from.
  const organizerUserId = direction === 'outbound' ? userForExtension(ctx.config, from) : null;

  return {
    provider: YEASTAR_PROVIDER,
    providerCallId: callId,
    direction,
    callerNumber: party(from),
    calleeNumber: party(to),
    organizerUserId,
    startedAt,
    endedAt,
    durationSeconds: direction === 'missed' ? 0 : Math.max(0, talkDuration || callDuration),
    modality: 'audio',
    raw: { ...msg },
  };
}

/** The recording file the PBX named on the call-end event, if any. */
export function yeastarRecordingName(raw: Record<string, unknown> | null | undefined): string | null {
  if (!raw) return null;
  return text(raw.recording) ?? text(raw.recording_path);
}

export type YeastarCallEventKind = 'ringing' | 'connected' | 'ended';

export interface YeastarCallStateEvent {
  kind: YeastarCallEventKind;
  /** The extension the call is on. */
  extension: string;
  callId: string;
  callerNumber: string | null;
  callerName: string | null;
  at: string;
}

const MEMBER_STATUS_KINDS: Record<string, YeastarCallEventKind> = {
  ALERT: 'ringing',
  RING: 'ringing',
  ANSWER: 'connected',
  ANSWERED: 'connected',
  BYE: 'ended',
};

/** The channel roles a 30011 member can carry; only `extension` rings a user. */
const MEMBER_ROLES = ['extension', 'inbound', 'outbound', 'internal'] as const;

function memberEntries(msg: Record<string, unknown>): Array<{ role: string; member: Record<string, unknown> }> {
  const members = Array.isArray(msg.members) ? msg.members : [];
  const entries: Array<{ role: string; member: Record<string, unknown> }> = [];
  for (const raw of members) {
    const wrapper = obj(raw);
    if (!wrapper) continue;
    for (const role of MEMBER_ROLES) {
      const member = obj(wrapper[role]);
      if (member) entries.push({ role, member });
    }
  }
  return entries;
}

/**
 * 30011 Call State Changed → one card event per mapped extension member. The
 * caller's number comes off the trunk-side member (or the call-level fields)
 * because an extension member only names itself.
 */
export function mapYeastarCallState(
  msg: Record<string, unknown> | null,
  config: YeastarExtensionMapHolder,
  at: string = new Date().toISOString(),
): YeastarCallStateEvent[] {
  if (!msg) return [];
  const callId = text(msg.call_id);
  if (!callId) return [];

  const entries = memberEntries(msg);
  const trunkEntry = entries.find((entry) => entry.role === 'inbound' || entry.role === 'outbound');
  const trunkSide = trunkEntry?.member;
  const isOutbound = trunkEntry?.role === 'outbound';
  const callerNumber =
    text(trunkSide?.from) ?? text(msg.call_from) ?? text(trunkSide?.number) ?? null;
  const callerName = text(trunkSide?.from_name) ?? text(msg.caller_id_name) ?? null;

  const events: YeastarCallStateEvent[] = [];
  for (const { role, member } of entries) {
    if (role !== 'extension') continue;
    const extension = text(member.number) ?? text(member.ext_num);
    if (!extension) continue;
    const kind = MEMBER_STATUS_KINDS[(text(member.member_status) ?? '').toUpperCase()];
    if (!kind) continue;
    // Click-to-call rings the dialing extension first, so on an outbound call
    // the extension member is the originator, not a callee: a card there would
    // announce the tech's own call back to them with their own extension as the
    // caller. No state of an outbound call raises one — the card now *stays*
    // through `connected`, so letting that one through would put a nameless
    // in-call card on the screen of every technician who dials out.
    if (isOutbound) continue;
    if (!userForExtension(config, extension)) continue;
    events.push({ kind, extension, callId, callerNumber, callerName, at });
  }
  return events;
}
