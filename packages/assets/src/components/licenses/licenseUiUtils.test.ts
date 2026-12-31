import { describe, expect, it } from 'vitest';
import {
  LICENSE_SEAT_HOLDER_KINDS,
  canCheckInSeat,
  formatSeatUsage,
  getLicenseExpiryState,
  licenseCalendarDate,
  licenseDetailHref,
  seatUsagePercent,
} from './licenseUiUtils';

describe('licenseUiUtils', () => {
  it('formats seat usage as used / total and clamps the bar', () => {
    expect(formatSeatUsage(18, 25)).toBe('18 / 25');
    expect(seatUsagePercent(18, 25)).toBe(72);
    expect(seatUsagePercent(30, 25)).toBe(100);
    expect(seatUsagePercent(0, 0)).toBe(0);
  });

  it('classifies expiry as none, active, expiring soon or expired', () => {
    const today = '2026-12-12';
    expect(getLicenseExpiryState(null, today)).toBe('none');
    expect(getLicenseExpiryState('2026-12-11T00:00:00.000Z', today)).toBe('expired');
    expect(getLicenseExpiryState('2026-12-12T00:00:00.000Z', today)).toBe('expiring_soon');
    expect(getLicenseExpiryState('2027-01-11T00:00:00.000Z', today)).toBe('expiring_soon');
    expect(getLicenseExpiryState('2027-01-12T00:00:00.000Z', today)).toBe('active');
  });

  it('reads the calendar date of a stored timestamp without timezone drift', () => {
    expect(licenseCalendarDate('2026-12-31T00:00:00.000Z')).toBe('2026-12-31');
    expect(licenseCalendarDate(null)).toBeNull();
  });

  it('limits seat holders to contact, user and asset', () => {
    expect([...LICENSE_SEAT_HOLDER_KINDS]).toEqual(['contact', 'user', 'asset']);
  });

  it('only allows check-in for reassignable licenses', () => {
    expect(canCheckInSeat({ reassignable: true })).toBe(true);
    expect(canCheckInSeat({ reassignable: false })).toBe(false);
  });

  it('builds the detail href from the license id', () => {
    expect(licenseDetailHref('abc')).toBe('/msp/assets/licenses/abc');
  });
});
