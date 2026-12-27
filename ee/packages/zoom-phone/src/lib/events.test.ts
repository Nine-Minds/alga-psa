import { expect, it } from 'vitest';
import { isInternalZoomCall, mapZoomCall, zoomElements, zoomTranscriptText } from './events';

it.each([
  ['callee', 'answered', 'inbound', 'agent'],
  ['callee', 'no_answer', 'missed', 'agent'],
  ['callee', 'ring_timeout', 'missed', 'agent'],
  ['callee', 'unconnected', 'missed', 'agent'],
  ['callee', 'call_failed', 'missed', 'agent'],
  ['caller', 'answered', 'outbound', 'other'],
])('T003 maps %s %s call elements', (side, result, direction, organizerUserId) => {
  const event = `phone.${side}_call_element_completed`;
  const element = {
    call_id: 'call', result, caller_did_number: '+12025550100', callee_did_number: '+12025550101',
    caller_ext_number: '101', callee_ext_number: '102',
    start_time: '2026-12-05T10:00:00Z', end_time: '2026-12-05T10:00:35Z', talk_time: 25,
  };
  const batch = zoomElements({ event, payload: { object: { call_elements: [element, element] } } });
  expect(batch).toHaveLength(2);
  expect(mapZoomCall(event, batch[0], { 101: 'other', 102: 'agent' })).toMatchObject({
    provider: 'zoom-phone', providerCallId: 'call', direction, organizerUserId, durationSeconds: 35,
    raw: { talkTimeSeconds: 25 },
    callerNumber: { raw: '+12025550100' }, calleeNumber: { raw: '+12025550101' },
    startedAt: '2026-12-05T10:00:00.000Z', endedAt: '2026-12-05T10:00:35.000Z',
  });
});

it.each([
  'voicemail', 'hang_up', 'canceled', 'call_failed', 'unconnected', 'rejected', 'busy',
  'ring_timeout', 'overflowed', 'no_answer', 'invalid_key', 'invalid_operation',
  'abandoned', 'system_blocked', 'service_unavailable',
])('classifies unsuccessful inbound result %s without reversing outbound calls', result => {
  const element = { call_id: 'call', result };
  expect(mapZoomCall('phone.callee_call_element_completed', element, {}).direction).toBe('missed');
  expect(mapZoomCall('phone.caller_call_element_completed', element, {}).direction).toBe('outbound');
});

it.each(['answered', 'accepted', 'picked_up', 'connected', 'succeeded'])('keeps %s inbound', result => {
  expect(mapZoomCall('phone.callee_call_element_completed', { call_id: 'call', result }, {}).direction).toBe('inbound');
});

it('separates a voicemail ID from its optional originating leg', () => {
  const media = { call_id: 'call', id: 'message' };
  expect(mapZoomCall('phone.voicemail_received', media, {}).raw).toMatchObject({
    callElementId: undefined, mediaArtifactId: 'voicemail:message',
  });
  expect(mapZoomCall('phone.voicemail_received', { ...media, call_element_id: 'leg' }, {}).raw)
    .toMatchObject({ callElementId: 'leg', mediaArtifactId: 'voicemail:message' });
});

it.each([
  ['phone.callee_call_element_completed', { connect_type: 'internal', caller_number_type: 'zoom_pstn', callee_number_type: 'zoom_pstn' }, true],
  ['phone.caller_call_element_completed', { connect_type: 'internal' }, true],
  ['phone.callee_call_element_completed', { connect_type: 'external', caller_number_type: 'external_pstn' }, false],
  ['phone.caller_call_element_completed', {}, false],
  // A voicemail is internal whenever a colleague left it.
  ['phone.voicemail_received', { caller_number_type: 1, callee_number_type: 2 }, true],
  ['phone.voicemail_transcript_completed', { caller_number_type: 2, callee_number_type: 1 }, false],
  // A recording needs both parties inside the account.
  ['phone.recording_completed', { caller_number_type: 1, callee_number_type: 1 }, true],
  ['phone.recording_completed', { caller_number_type: 1, callee_number_type: 2 }, false],
  ['phone.recording_transcript_completed', { caller_number_type: 2, callee_number_type: 1 }, false],
  ['phone.recording_completed', {}, false],
])('tells internal traffic apart for %s %o', (event, element, internal) => {
  expect(isInternalZoomCall(event, element)).toBe(internal);
});

it('renders transcript JSON as readable lines and rejects anything else', () => {
  expect(zoomTranscriptText(JSON.stringify({ type: 'zoom_transcript', timeline: [
    { text: 'Hello. ', raw_text: 'hello', ts: '00:00:00.000', end_ts: '00:00:00.600', userId: '101' },
    { text: ' ' }, { text: 'My printer is on fire.', ts: '00:01:02.500' }, { text: 'Again.' },
  ] }))).toBe('[00:00:00] 101: Hello.\n[00:01:02] My printer is on fire.\nAgain.');
  expect(zoomTranscriptText('{"timeline":[]}')).toBe('');
  for (const body of ['WEBVTT', '{"code":12002}']) expect(() => zoomTranscriptText(body)).toThrow();
});
