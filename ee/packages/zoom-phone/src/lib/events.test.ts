import { expect, it } from 'vitest';
import { mapZoomCall, zoomElements } from './events';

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
