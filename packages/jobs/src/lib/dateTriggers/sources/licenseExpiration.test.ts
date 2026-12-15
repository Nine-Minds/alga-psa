import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn() }));

import { addDaysToLicenseDate, buildLicenseExpirationOccurrences } from './licenseExpiration';

const row = { license_id: 'l1', client_id: 'c1', client_name: 'Acme', name: 'Office', seats: 5, expiration_date: '2026-12-20T10:00:00Z', termination_date: null };

describe('license.expiration occurrences', () => {
  it('does calendar-day math across month and year boundaries', () => {
    expect(addDaysToLicenseDate('2027-01-02', -3)).toBe('2026-12-30');
    expect(addDaysToLicenseDate('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('emits a reminder at lead days and an expiration with distinct cycle keys', () => {
    const all = buildLicenseExpirationOccurrences(row, 'UTC', 3, '2026-12-01', '2026-12-31');
    expect(all.map((o) => [o.occursOn, o.payload.trigger, o.cycleKey])).toEqual([
      ['2026-12-20', 'expiration', '2026-12-20:expiration'],
      ['2026-12-17', 'reminder', '2026-12-20:reminder'],
    ]);
    expect(all[1].payload).toMatchObject({ licenseId: 'l1', reminderLeadDays: 3, daysUntilExpiration: 3, expirationDate: '2026-12-20', seats: 5 });
    expect(all[0].payload).toMatchObject({ reminderLeadDays: 3, daysUntilExpiration: 0 });
  });

  it('only returns occurrences whose own date is in the window', () => {
    expect(buildLicenseExpirationOccurrences(row, 'UTC', 3, '2026-12-17', '2026-12-17').map((o) => o.payload.trigger)).toEqual(['reminder']);
    expect(buildLicenseExpirationOccurrences(row, 'UTC', 3, '2026-12-20', '2026-12-20').map((o) => o.payload.trigger)).toEqual(['expiration']);
  });

  it('omits the reminder when the lead time is null', () => {
    expect(buildLicenseExpirationOccurrences(row, 'UTC', null, '2026-12-01', '2026-12-31').map((o) => o.payload.trigger)).toEqual(['expiration']);
  });

  it('buckets the expiration into the tenant-local day', () => {
    const late = { ...row, expiration_date: '2026-12-20T02:00:00Z' };
    expect(buildLicenseExpirationOccurrences(late, 'America/New_York', null, '2026-12-01', '2026-12-31')[0].occursOn).toBe('2026-12-19');
  });

  it('skips occurrences on or after termination', () => {
    const terminatedEarlier = { ...row, termination_date: '2026-12-10T00:00:00Z' };
    expect(buildLicenseExpirationOccurrences(terminatedEarlier, 'UTC', 3, '2026-12-01', '2026-12-31')).toEqual([]);
    const terminatedBetween = { ...row, termination_date: '2026-12-18T00:00:00Z' };
    expect(buildLicenseExpirationOccurrences(terminatedBetween, 'UTC', 3, '2026-12-01', '2026-12-31').map((o) => o.payload.trigger)).toEqual(['reminder']);
    const terminatedOnExpiry = { ...row, termination_date: '2026-12-20T00:00:00Z' };
    expect(buildLicenseExpirationOccurrences(terminatedOnExpiry, 'UTC', 3, '2026-12-01', '2026-12-31').map((o) => o.payload.trigger)).toEqual(['reminder']);
  });
});
