import { describe, expect, it } from 'vitest';
import { nextCheckForOpenCheckout } from '../licenseOrderPayment';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('nextCheckForOpenCheckout', () => {
  const nowMs = Date.parse('2027-01-02T12:00:00.000Z');
  const nowSec = Math.floor(nowMs / 1000);
  const expiresIn24h = nowSec + 24 * 3600;

  it('schedules a fresh checkout (age 0) in 5 minutes', () => {
    const next = nextCheckForOpenCheckout(expiresIn24h, { createdAt: nowSec, nowMs });
    expect(next.getTime() - nowMs).toBe(5 * MINUTE);
  });

  it.each([
    ['10m old (< 30m)', 10 * MINUTE, 5 * MINUTE],
    ['29m old (< 30m)', 29 * MINUTE, 5 * MINUTE],
    ['30m old (30m..2h)', 30 * MINUTE, 15 * MINUTE],
    ['45m old (30m..2h)', 45 * MINUTE, 15 * MINUTE],
    ['119m old (30m..2h)', 119 * MINUTE, 15 * MINUTE],
    ['2h old (>= 2h)', 2 * HOUR, 60 * MINUTE],
    ['3h old (>= 2h)', 3 * HOUR, 60 * MINUTE],
  ])('uses stepped cadence for a session %s', (_label, ageMs, expectedStepMs) => {
    const createdAt = Math.floor((nowMs - ageMs) / 1000);
    const next = nextCheckForOpenCheckout(expiresIn24h, { createdAt, nowMs });
    expect(next.getTime() - nowMs).toBe(expectedStepMs);
  });

  it('caps the next check at expires_at + 5 min when the step would overshoot expiry', () => {
    const createdAt = nowSec - (23 * 3600 + 40 * 60); // 23h40m old -> 60m step
    const expiresAt = nowSec + 20 * 60; // expires in 20m -> cap at +25m
    const next = nextCheckForOpenCheckout(expiresAt, { createdAt, nowMs });
    expect(next.getTime()).toBe(expiresAt * 1000 + 5 * MINUTE);
  });

  it('floors to now + 15 min when already past expires_at + 5 min', () => {
    const createdAt = nowSec - 25 * 3600;
    const expiresAt = nowSec - 10 * 60; // expired 10m ago, so expiry + 5m is in the past
    const next = nextCheckForOpenCheckout(expiresAt, { createdAt, nowMs });
    expect(next.getTime() - nowMs).toBe(15 * MINUTE);
  });

  it('floors to now + 15 min when right at expires_at + 5 min', () => {
    const createdAt = nowSec - 24 * 3600 - 5 * 60;
    const expiresAt = nowSec - 5 * 60; // expiry + 5m === nowMs
    const next = nextCheckForOpenCheckout(expiresAt, { createdAt, nowMs });
    expect(next.getTime() - nowMs).toBe(15 * MINUTE);
  });

  it('defaults to 15 min when createdAt is missing or null', () => {
    expect(nextCheckForOpenCheckout(expiresIn24h, { nowMs }).getTime() - nowMs).toBe(15 * MINUTE);
    expect(nextCheckForOpenCheckout(expiresIn24h, { createdAt: null, nowMs }).getTime() - nowMs).toBe(15 * MINUTE);
  });

  it('defaults expiresAt to now + 24h when null or undefined', () => {
    const freshNull = nextCheckForOpenCheckout(null, { createdAt: nowSec, nowMs });
    expect(freshNull.getTime() - nowMs).toBe(5 * MINUTE);

    const agedUndefined = nextCheckForOpenCheckout(undefined, { createdAt: nowSec - 3 * 3600, nowMs });
    expect(agedUndefined.getTime() - nowMs).toBe(60 * MINUTE);
  });
});
