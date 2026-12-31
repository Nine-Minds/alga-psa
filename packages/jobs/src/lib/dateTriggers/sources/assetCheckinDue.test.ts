import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn() }));
const emitOnce = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@alga-psa/event-bus/workflow/dateDomainEvents', () => ({
  emitDateDomainEventOnce: emitOnce,
  toTenantLocalDate: (instant: string | Date, timezone: string) => {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(instant instanceof Date ? instant : new Date(instant));
    const f = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${f.year}-${f.month}-${f.day}`;
  },
}));
vi.mock('@alga-psa/workflow-streams', () => ({ buildAssetCheckinDuePayload: vi.fn((p) => ({ built: true, ...p })) }));

import { assetCheckinDueSource, checkinDueDate, checkinDueOccurrencesFor, isCheckinDueOccurrenceInScan, resolveReminderLeadDays, type CheckinDueRow } from './assetCheckinDue';
import { buildAssetCheckinDuePayload } from '@alga-psa/workflow-streams';

const row = (overrides: Partial<CheckinDueRow> = {}): CheckinDueRow => ({
  checkout_id: 'co-1', item_kind: 'asset', item_id: 'asset-1', asset_id: 'asset-1', asset_name: 'Laptop', client_id: 'client-1', client_name: 'Acme',
  holder_kind: 'contact', holder_id: 'contact-1', expected_checkin_at: '2026-12-20T15:00:00.000Z', reminder_lead_days: 3, timezone: 'UTC', ...overrides,
});

describe('resolveReminderLeadDays', () => {
  it('treats null and 0 (reminders off) and invalid values as no reminder', () => {
    expect(resolveReminderLeadDays(null)).toBe(0);
    expect(resolveReminderLeadDays(0)).toBe(0);
    expect(resolveReminderLeadDays(-2)).toBe(0);
    expect(resolveReminderLeadDays(1.5)).toBe(0);
  });
  it('uses the configured lead, and the new-tenant default (3) when the tenant has no settings row', () => {
    expect(resolveReminderLeadDays(7)).toBe(7);
    expect(resolveReminderLeadDays(undefined)).toBe(3);
  });
});

describe('checkinDueDate', () => {
  it('projects a timestamp onto the tenant-local calendar date', () => {
    expect(checkinDueDate('2026-12-20T03:30:00.000Z', 'America/New_York')).toBe('2026-12-19');
    expect(checkinDueDate('2026-12-20T03:30:00.000Z', 'Pacific/Auckland')).toBe('2026-12-20');
    expect(checkinDueDate('2026-12-20T23:30:00.000Z', 'Asia/Tokyo')).toBe('2026-12-21');
  });
  it('keeps a bare date (stored as UTC midnight) on its own calendar day in any timezone', () => {
    expect(checkinDueDate('2026-12-20T00:00:00.000Z', 'America/Los_Angeles')).toBe('2026-12-20');
    expect(checkinDueDate(new Date('2026-12-20T00:00:00.000Z'), 'Asia/Tokyo')).toBe('2026-12-20');
  });
});

describe('checkinDueOccurrencesFor', () => {
  it('returns a reminder (lead days before) and a due occurrence keyed on the expected date', () => {
    const [reminder, due] = checkinDueOccurrencesFor(row());
    expect(reminder).toMatchObject({ entityId: 'co-1', clientId: 'client-1', occursOn: '2026-12-17', cycleKey: 'reminder:2026-12-20' });
    expect(reminder.payload).toMatchObject({ phase: 'reminder', daysUntilDue: 3, dueDate: '2026-12-20', checkoutId: 'co-1', assetId: 'asset-1', assetName: 'Laptop', clientName: 'Acme', occursOn: '2026-12-17' });
    expect(due).toMatchObject({ entityId: 'co-1', occursOn: '2026-12-20', cycleKey: 'due:2026-12-20' });
    expect(due.payload).toMatchObject({ phase: 'due', daysUntilDue: 0, dueDate: '2026-12-20', expectedCheckinAt: '2026-12-20T15:00:00.000Z' });
  });

  it('re-arms: a different expected date gives different cycle keys for every phase', () => {
    const before = checkinDueOccurrencesFor(row());
    const after = checkinDueOccurrencesFor(row({ expected_checkin_at: '2026-12-27T15:00:00.000Z' }));
    expect(after).toHaveLength(3);
    for (let i = 0; i < 3; i += 1) {
      expect(after[i].cycleKey).not.toBe(before[i].cycleKey);
      expect(after[i].occursOn).not.toBe(before[i].occursOn);
    }
  });

  it.each([null, 0])('emits only the due and overdue occurrences when the reminder lead time is %s', (lead) => {
    const occurrences = checkinDueOccurrencesFor(row({ reminder_lead_days: lead }));
    expect(occurrences.map((o) => o.payload.phase)).toEqual(['due', 'overdue']);
  });

  it('uses the tenant timezone for both phase dates, across a month boundary', () => {
    // 2026-01-02T03:00Z is still Jan 1 in New York; 3 days earlier is Dec 29.
    const [reminder, due] = checkinDueOccurrencesFor(row({ expected_checkin_at: '2026-01-02T03:00:00.000Z', timezone: 'America/New_York' }));
    expect(due.occursOn).toBe('2026-01-01');
    expect(reminder.occursOn).toBe('2025-12-29');
  });

  it('carries the resolved holder name, asset name and client name, and omits a blank holder name', () => {
    const [, due] = checkinDueOccurrencesFor(row({ holder_name: '  Pat Holder ' }));
    expect(due.payload).toMatchObject({ holderName: 'Pat Holder', assetName: 'Laptop', clientName: 'Acme', holderKind: 'contact' });
    for (const holder_name of [null, undefined, '   ']) {
      const [, blank] = checkinDueOccurrencesFor(row({ holder_name }));
      expect(blank.payload).not.toHaveProperty('holderName');
    }
  });

  it('omits asset fields for non-asset items (loaner products, licenses)', () => {
    const [due] = checkinDueOccurrencesFor(row({ item_kind: 'product', asset_id: null, asset_name: null, reminder_lead_days: 0 }));
    expect(due.payload).not.toHaveProperty('assetId');
    expect(due.payload).toMatchObject({ itemKind: 'product', itemId: 'asset-1' });
  });
});

describe('the overdue occurrence', () => {
  const dateOnly = (date: string) => `${date}T00:00:00.000Z`;
  const overdueOf = (overrides: Partial<CheckinDueRow>) => checkinDueOccurrencesFor(row(overrides)).find((o) => o.payload.phase === 'overdue')!;

  it('a date-only checkout is overdue the day after its due date, at tenant-local midnight (UTC, west and east)', () => {
    expect(overdueOf({ expected_checkin_at: dateOnly('2026-12-20') })).toMatchObject({
      occursOn: '2026-12-21', cycleKey: 'overdue:2026-12-20T00:00:00.000Z',
      payload: { phase: 'overdue', dueDate: '2026-12-20', daysUntilDue: 0, overdueAt: '2026-12-21T00:00:00.000Z' },
    });
    expect(overdueOf({ expected_checkin_at: dateOnly('2026-12-20'), timezone: 'America/Los_Angeles' })).toMatchObject({
      occursOn: '2026-12-21', payload: { dueDate: '2026-12-20', overdueAt: '2026-12-21T08:00:00.000Z' },
    });
    expect(overdueOf({ expected_checkin_at: dateOnly('2026-12-20'), timezone: 'Pacific/Auckland' })).toMatchObject({
      occursOn: '2026-12-21', payload: { dueDate: '2026-12-20', overdueAt: '2026-12-20T11:00:00.000Z' },
    });
  });

  it('a timed deadline is overdue at the deadline, on its tenant-local day', () => {
    expect(overdueOf({})).toMatchObject({ occursOn: '2026-12-20', payload: { dueDate: '2026-12-20', overdueAt: '2026-12-20T15:00:00.000Z' } });
    expect(overdueOf({ expected_checkin_at: '2026-12-21T03:00:00.000Z', timezone: 'America/Los_Angeles' }))
      .toMatchObject({ occursOn: '2026-12-20', payload: { dueDate: '2026-12-20', overdueAt: '2026-12-21T03:00:00.000Z' } });
  });

  it('re-arms when only the time of a timed deadline changes', () => {
    expect(overdueOf({ expected_checkin_at: '2026-12-20T18:00:00.000Z' }).cycleKey).not.toBe(overdueOf({}).cycleKey);
  });
});

describe('isCheckinDueOccurrenceInScan', () => {
  const dateOnly = (date: string) => `${date}T00:00:00.000Z`;
  const scanAt = (iso: string, today: string, occurrence: ReturnType<typeof checkinDueOccurrencesFor>[number]) =>
    isCheckinDueOccurrenceInScan(occurrence, today, today, { today, now: new Date(iso) });
  const phases = (overrides: Partial<CheckinDueRow>) => Object.fromEntries(checkinDueOccurrencesFor(row(overrides)).map((o) => [o.payload.phase, o]));

  it('date-only due today (UTC): the due phase fires today, the overdue phase only from the next midnight', () => {
    const p = phases({ expected_checkin_at: dateOnly('2026-12-20') });
    expect(scanAt('2026-12-20T23:05:00Z', '2026-12-20', p.due)).toBe(true);
    expect(scanAt('2026-12-20T23:05:00Z', '2026-12-20', p.overdue)).toBe(false);
    expect(scanAt('2026-12-21T00:05:00Z', '2026-12-21', p.overdue)).toBe(true);
    expect(scanAt('2026-12-19T12:00:00Z', '2026-12-19', p.overdue)).toBe(false);
  });

  it('date-only, west of UTC: not overdue after UTC midnight while it is still the due date locally', () => {
    const p = phases({ expected_checkin_at: dateOnly('2026-12-20'), timezone: 'America/Los_Angeles' });
    // 2026-12-21T05:05Z is 21:05 on the 20th in Los Angeles: the local scan day is still the due date.
    expect(scanAt('2026-12-21T05:05:00Z', '2026-12-20', p.overdue)).toBe(false);
    expect(scanAt('2026-12-21T08:05:00Z', '2026-12-21', p.overdue)).toBe(true);
  });

  it('date-only, east of UTC: overdue at local midnight, before UTC midnight', () => {
    const p = phases({ expected_checkin_at: dateOnly('2026-12-20'), timezone: 'Pacific/Auckland' });
    expect(scanAt('2026-12-20T10:05:00Z', '2026-12-20', p.overdue)).toBe(false);
    expect(scanAt('2026-12-20T11:05:00Z', '2026-12-21', p.overdue)).toBe(true);
  });

  it('timed deadline: held back on its day until the deadline, caught up the next day if it fell after the last scan', () => {
    const p = phases({ expected_checkin_at: '2026-12-20T23:30:00.000Z' });
    expect(scanAt('2026-12-20T08:05:00Z', '2026-12-20', p.overdue)).toBe(false);
    expect(scanAt('2026-12-20T23:05:00Z', '2026-12-20', p.overdue)).toBe(false);
    expect(scanAt('2026-12-21T00:05:00Z', '2026-12-21', p.overdue)).toBe(true);
    expect(scanAt('2026-12-22T00:05:00Z', '2026-12-22', p.overdue)).toBe(false);
  });

  it('without a scan clock filters by date only; an overdue date after today (a fire-N-days-before trigger) is kept', () => {
    const p = phases({ expected_checkin_at: '2026-12-20T15:00:00.000Z' });
    expect(isCheckinDueOccurrenceInScan(p.overdue, '2026-12-20', '2026-12-20')).toBe(true);
    expect(isCheckinDueOccurrenceInScan(p.overdue, '2026-12-19', '2026-12-20', { today: '2026-12-19', now: new Date('2026-12-19T09:00:00Z') })).toBe(true);
    expect(isCheckinDueOccurrenceInScan(p.reminder, '2026-12-18', '2026-12-18')).toBe(false);
  });
});

describe('asset.checkin_due domain event', () => {
  it('is a same-day (windowDays 0) ASSET_CHECKIN_DUE emission', () => {
    expect(assetCheckinDueSource.domainEvent).toMatchObject({ eventType: 'ASSET_CHECKIN_DUE', windowDays: 0 });
  });

  it('emits through the ledger with the checkout as entity, the phase + expected date as cycle key, and the phase in the payload', async () => {
    emitOnce.mockClear(); // vitest shuffles test order; the holder-name test also calls these mocks
    vi.mocked(buildAssetCheckinDuePayload).mockClear();
    const [reminder, due] = checkinDueOccurrencesFor(row());
    await assetCheckinDueSource.domainEvent!.emitOnce({} as any, 'tenant-1', reminder, 0);
    await assetCheckinDueSource.domainEvent!.emitOnce({} as any, 'tenant-1', due, 0);
    expect(emitOnce).toHaveBeenCalledTimes(2);
    const calls = emitOnce.mock.calls as unknown as Array<[unknown, string, Record<string, any>]>;
    expect(calls[0][2]).toMatchObject({ eventType: 'ASSET_CHECKIN_DUE', entityId: 'co-1', cycleKey: 'reminder:2026-12-20', occursOn: '2026-12-17' });
    expect(calls[1][2]).toMatchObject({ eventType: 'ASSET_CHECKIN_DUE', entityId: 'co-1', cycleKey: 'due:2026-12-20', occursOn: '2026-12-20' });
    expect(buildAssetCheckinDuePayload).toHaveBeenNthCalledWith(1, expect.objectContaining({ checkoutId: 'co-1', clientId: 'client-1', phase: 'reminder', daysUntilDue: 3, expectedCheckinAt: '2026-12-20T15:00:00.000Z', assetId: 'asset-1' }));
    expect(buildAssetCheckinDuePayload).toHaveBeenNthCalledWith(2, expect.objectContaining({ phase: 'due', daysUntilDue: 0 }));
  });

  it('passes the holder name through to the domain event payload builder', async () => {
    vi.mocked(buildAssetCheckinDuePayload).mockClear();
    const [, due] = checkinDueOccurrencesFor(row({ holder_name: 'Pat Holder' }));
    await assetCheckinDueSource.domainEvent!.emitOnce({} as any, 'tenant-1', due, 0);
    expect(buildAssetCheckinDuePayload).toHaveBeenCalledWith(expect.objectContaining({ holderName: 'Pat Holder' }));
  });
});
