import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reserveWaitSlot, resetWaitSlots } from '../waitSlots';

const NOW = new Date('2026-12-22T12:00:00.000Z').getTime();
const reserve = (key: string, over: Partial<Parameters<typeof reserveWaitSlot>[1]> = {}) =>
  reserveWaitSlot(key, { earliestAt: NOW + 600, latestAt: NOW + 3_600_000, intervalMs: 600, ...over }) - NOW;

beforeEach(() => {
  resetWaitSlots();
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => vi.useRealTimers());

describe('reserveWaitSlot', () => {
  it('gives the waiting deliveries of one webhook one slot per interval', () => {
    expect([reserve('a'), reserve('a'), reserve('a')]).toEqual([600, 1200, 1800]);
  });

  it('keeps webhooks apart', () => {
    reserve('a');
    expect(reserve('b')).toBe(600);
  });

  it('starts over once the reserved slots have passed', () => {
    reserve('a');
    vi.setSystemTime(NOW + 10_000);
    expect(reserve('a', { earliestAt: NOW + 10_600 })).toBe(10_600);
  });

  it('caps the slot at the limit without pushing later deliveries back', () => {
    const latestAt = NOW + 1_000;
    expect([reserve('a', { latestAt }), reserve('a', { latestAt }), reserve('a', { latestAt })]).toEqual([600, 1000, 1000]);
    expect(reserve('a')).toBe(1200);
  });
});
