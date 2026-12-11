import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/telephony', () => ({
  // The real normalizer is exercised by the telephony core's own suite; here
  // it only has to be deterministic so the mapping assertions stay readable.
  normalizeToE164: (value: string | null | undefined) => {
    if (typeof value !== 'string') return null;
    const digits = value.replace(/[^\d]/g, '');
    if (digits.length === 10) return `+1${digits}`;
    if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
    return value.startsWith('+') ? value : null;
  },
}));

import {
  mapYeastarCallEnd,
  mapYeastarCallState,
  parseYeastarEnvelope,
  parseYeastarTimestamp,
  verifyYeastarSignature,
  yeastarRecordingName,
  yeastarSignature,
  YEASTAR_EVENT_CALL_END,
} from './events';

const SECRET = 'KxA9t2Qb7ZmR4nP1sVfL6yJ3dH8cW5eT';

const CONFIG = {
  extensions: [
    { extension: '1000', pbxDisplayName: 'Ada Byron', pbxEmail: 'ada@msp.test', userId: 'user-ada', mappedBy: 'auto' as const },
    { extension: '1001', pbxDisplayName: 'Unmapped', pbxEmail: '', userId: null, mappedBy: null },
  ],
};

function callEndMsg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    call_id: 'call-1700',
    uid: 'uid-1700',
    time_start: '2026-12-05 14:03:21',
    call_from: '+15551230000',
    call_to: '1000',
    call_duration: 65,
    talk_duration: 42,
    status: 'ANSWERED',
    type: 'inbound',
    ...over,
  };
}

describe('Yeastar webhook signature', () => {
  it('T001: accepts a known-good Base64 HMAC-SHA256 vector over the raw body', () => {
    const body = '{"type":30012,"sn":"3633xxxxxx","msg":"{}"}';
    const expected = crypto.createHmac('sha256', SECRET).update(body, 'utf8').digest('base64');
    expect(yeastarSignature(body, SECRET)).toBe(expected);
    expect(verifyYeastarSignature(body, expected, SECRET)).toBe(true);
    // Base64, not hex: a hex digest of the same body must not pass.
    expect(verifyYeastarSignature(body, crypto.createHmac('sha256', SECRET).update(body).digest('hex'), SECRET)).toBe(false);
  });

  it('T001: rejects a tampered body, the wrong secret, and a missing header', () => {
    const body = '{"type":30012,"sn":"3633xxxxxx","msg":"{}"}';
    const signature = yeastarSignature(body, SECRET);
    expect(verifyYeastarSignature(`${body} `, signature, SECRET)).toBe(false);
    expect(verifyYeastarSignature(body, signature, 'another-secret-entirely-32-chars')).toBe(false);
    expect(verifyYeastarSignature(body, null, SECRET)).toBe(false);
    expect(verifyYeastarSignature(body, '', SECRET)).toBe(false);
    expect(verifyYeastarSignature(body, signature, null)).toBe(false);
  });
});

describe('Yeastar envelope parsing', () => {
  it('T002: accepts msg as a JSON string', () => {
    const envelope = parseYeastarEnvelope(JSON.stringify({ type: 30012, sn: '3633', msg: JSON.stringify(callEndMsg()) }));
    expect(envelope?.type).toBe(YEASTAR_EVENT_CALL_END);
    expect(envelope?.sn).toBe('3633');
    expect(envelope?.msg?.call_id).toBe('call-1700');
    expect(envelope?.isTest).toBe(false);
  });

  it('T002: accepts msg as an object', () => {
    const envelope = parseYeastarEnvelope(JSON.stringify({ type: 30012, sn: '3633', msg: callEndMsg() }));
    expect(envelope?.msg?.call_id).toBe('call-1700');
  });

  it('T002: recognises the PBX test ping and refuses a non-JSON body', () => {
    const test = parseYeastarEnvelope(JSON.stringify({ event: 'test', sn: '3633' }));
    expect(test?.isTest).toBe(true);
    expect(test?.type).toBeNull();
    expect(parseYeastarEnvelope('not json at all')).toBeNull();
    expect(parseYeastarEnvelope('[1,2,3]')).toBeNull();
  });

  it('T002: a numeric string event id still resolves to the event', () => {
    expect(parseYeastarEnvelope(JSON.stringify({ type: '30012', msg: '{}' }))?.type).toBe(30012);
  });
});

describe('parseYeastarTimestamp', () => {
  it('T002: reads a naive PBX timestamp as UTC and passes an offset through', () => {
    expect(parseYeastarTimestamp('2026-12-05 14:03:21')).toBe('2026-12-05T14:03:21.000Z');
    expect(parseYeastarTimestamp('2026-12-05T14:03:21+01:00')).toBe('2026-12-05T13:03:21.000Z');
    expect(parseYeastarTimestamp(1796653401)).toBe(new Date(1796653401000).toISOString());
    expect(parseYeastarTimestamp('nonsense')).toBeNull();
    expect(parseYeastarTimestamp(null)).toBeNull();
  });
});

describe('mapYeastarCallEnd (30012)', () => {
  it('T002: an answered inbound call maps to an inbound record with both parties', () => {
    const record = mapYeastarCallEnd(callEndMsg(), { config: CONFIG, defaultCountryCode: 'US' });
    expect(record).toMatchObject({
      provider: 'yeastar',
      providerCallId: 'call-1700',
      direction: 'inbound',
      callerNumber: { raw: '+15551230000', e164: '+15551230000' },
      calleeNumber: { raw: '1000', e164: null },
      organizerUserId: null,
      startedAt: '2026-12-05T14:03:21.000Z',
      endedAt: '2026-12-05T14:04:26.000Z',
      durationSeconds: 42,
      modality: 'audio',
    });
    expect(record?.raw).toMatchObject({ status: 'ANSWERED' });
  });

  it('T002: inbound VOICEMAIL, NO ANSWER, BUSY and ABANDONED are missed calls with no duration', () => {
    for (const status of ['VOICEMAIL', 'NO ANSWER', 'BUSY', 'ABANDONED']) {
      const record = mapYeastarCallEnd(callEndMsg({ status, talk_duration: 0 }), { config: CONFIG });
      expect(record?.direction, status).toBe('missed');
      expect(record?.durationSeconds, status).toBe(0);
    }
  });

  it('T002: an outbound call is attributed to the dialing extension s user', () => {
    const record = mapYeastarCallEnd(
      callEndMsg({ type: 'outbound', call_from: '1000', call_to: '5551230000', status: 'ANSWERED' }),
      { config: CONFIG, defaultCountryCode: 'US' },
    );
    expect(record?.direction).toBe('outbound');
    expect(record?.organizerUserId).toBe('user-ada');
    expect(record?.calleeNumber).toEqual({ raw: '5551230000', e164: '+15551230000' });
  });

  it('T002: an outbound call from an unmapped extension journals without an organizer', () => {
    const record = mapYeastarCallEnd(callEndMsg({ type: 'outbound', call_from: '1001', call_to: '5551230000' }), {
      config: CONFIG,
    });
    expect(record?.organizerUserId).toBeNull();
  });

  it('T002: internal calls, unknown types and payloads without a call id are skipped', () => {
    expect(mapYeastarCallEnd(callEndMsg({ type: 'internal' }), { config: CONFIG })).toBeNull();
    expect(mapYeastarCallEnd(callEndMsg({ type: 'conference' }), { config: CONFIG })).toBeNull();
    expect(mapYeastarCallEnd({ type: 'inbound' }, { config: CONFIG })).toBeNull();
    expect(mapYeastarCallEnd(null, { config: CONFIG })).toBeNull();
  });

  it('T002: string durations from the PBX are tolerated', () => {
    const record = mapYeastarCallEnd(callEndMsg({ call_duration: '65', talk_duration: '42' }), { config: CONFIG });
    expect(record?.durationSeconds).toBe(42);
    expect(record?.endedAt).toBe('2026-12-05T14:04:26.000Z');
  });

  it('T006: a redelivered call-end event maps to the same providerCallId, so the ingest dedupes', () => {
    const first = mapYeastarCallEnd(callEndMsg(), { config: CONFIG, defaultCountryCode: 'US' });
    // Same delivery, re-sent by the PBX after a timeout, and the same call
    // arriving with its msg as an object rather than a JSON string.
    const second = mapYeastarCallEnd(callEndMsg(), { config: CONFIG, defaultCountryCode: 'US' });
    expect(second?.providerCallId).toBe(first?.providerCallId);
    expect(second?.providerCallId).toBe('call-1700');
    // uid is the fallback only when call_id is absent; it never changes the key
    // for a call that has one.
    const noCallId = mapYeastarCallEnd(callEndMsg({ call_id: undefined }), { config: CONFIG });
    expect(noCallId?.providerCallId).toBe('uid-1700');
  });

  it('F017: the recording file name survives on the raw payload', () => {
    const record = mapYeastarCallEnd(callEndMsg({ recording: '20261205140321-1000-call.wav' }), { config: CONFIG });
    expect(yeastarRecordingName(record?.raw)).toBe('20261205140321-1000-call.wav');
    expect(yeastarRecordingName(callEndMsg())).toBeNull();
  });
});

describe('mapYeastarCallState (30011)', () => {
  const stateMsg = (memberStatus: string) => ({
    call_id: 'call-9001',
    members: [
      { inbound: { from: '+15557654321', from_name: 'Dorothy Gale', member_status: 'ANSWER' } },
      { extension: { number: '1000', member_status: memberStatus } },
    ],
  });

  it('T008: ALERT and RING on a mapped extension are ringing events with the caller', () => {
    for (const status of ['ALERT', 'RING']) {
      const events = mapYeastarCallState(stateMsg(status), CONFIG, '2026-12-05T14:00:00.000Z');
      expect(events).toEqual([
        {
          kind: 'ringing',
          extension: '1000',
          callId: 'call-9001',
          callerNumber: '+15557654321',
          callerName: 'Dorothy Gale',
          at: '2026-12-05T14:00:00.000Z',
        },
      ]);
    }
  });

  it('T008: ANSWER/ANSWERED connect the card and BYE ends it', () => {
    expect(mapYeastarCallState(stateMsg('ANSWER'), CONFIG)[0].kind).toBe('connected');
    expect(mapYeastarCallState(stateMsg('ANSWERED'), CONFIG)[0].kind).toBe('connected');
    expect(mapYeastarCallState(stateMsg('BYE'), CONFIG)[0].kind).toBe('ended');
  });

  it('T008: statuses with no card meaning, unmapped extensions and missing ids produce nothing', () => {
    expect(mapYeastarCallState(stateMsg('HOLD'), CONFIG)).toEqual([]);
    expect(mapYeastarCallState(stateMsg('EARLYMEDIA'), CONFIG)).toEqual([]);
    expect(
      mapYeastarCallState(
        { call_id: 'call-9001', members: [{ extension: { number: '1001', member_status: 'RING' } }] },
        CONFIG,
      ),
    ).toEqual([]);
    expect(mapYeastarCallState({ members: [] }, CONFIG)).toEqual([]);
    expect(mapYeastarCallState(null, CONFIG)).toEqual([]);
  });

  it('T008: a RING on the dialing extension of an outbound call raises no card', () => {
    // Click-to-call rings the tech's own extension first. Without the trunk-role
    // guard the tech would get an incoming-call card for their own call, with
    // their own extension as the caller number.
    const outbound = (memberStatus: string) => ({
      call_id: 'call-9003',
      call_from: '1000',
      members: [
        { outbound: { to: '+15557654321', member_status: 'ALERT' } },
        { extension: { number: '1000', member_status: memberStatus } },
      ],
    });
    expect(mapYeastarCallState(outbound('RING'), CONFIG)).toEqual([]);
    expect(mapYeastarCallState(outbound('ALERT'), CONFIG)).toEqual([]);
    // Clearing a card still passes: `ended` only dismisses one.
    expect(mapYeastarCallState(outbound('BYE'), CONFIG).map((event) => event.kind)).toEqual(['ended']);
    expect(mapYeastarCallState(outbound('ANSWER'), CONFIG).map((event) => event.kind)).toEqual(['connected']);
  });

  it('T008: every mapped extension in a ringing group gets its own event', () => {
    const events = mapYeastarCallState(
      {
        call_id: 'call-9002',
        call_from: '+15550001111',
        members: [
          { extension: { number: '1000', member_status: 'RING' } },
          { extension: { number: '1001', member_status: 'RING' } },
        ],
      },
      CONFIG,
    );
    expect(events.map((event) => event.extension)).toEqual(['1000']);
    expect(events[0].callerNumber).toBe('+15550001111');
  });
});
