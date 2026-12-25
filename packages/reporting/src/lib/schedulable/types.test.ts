import { describe, expect, it } from 'vitest';
import { findSchedulableReport } from './catalog';
import {
  MAX_CONSECUTIVE_FAILURES,
  PAUSED_REASONS,
  parseScheduleInput,
  validateScheduleParameters,
} from './types';

const WORKLOAD = findSchedulableReport('ticket-workload')!;
const PROJECT_HOURS = findSchedulableReport('project-hours')!;
const DEFERRED = findSchedulableReport('deferred-revenue')!;

function payload(overrides: Record<string, unknown> = {}) {
  return {
    reportId: 'ticket-workload',
    name: 'Weekly workload',
    parameters: { rangeToken: 'previousWeek', filters: {} },
    recurrence: { frequency: 'weekly', weekday: 1 },
    sendTime: '07:00',
    formats: { pdf: true, csv: false },
    includeLink: true,
    recipients: { userIds: ['3fa85f64-5717-4562-b3fc-2c963f66afa6'], contactIds: [] },
    ...overrides,
  };
}

describe('validateScheduleParameters', () => {
  it('accepts a window the report offers', () => {
    expect(validateScheduleParameters(WORKLOAD, { rangeToken: 'last7Days', filters: {} })).toEqual({ ok: true });
  });

  it('refuses a window the report does not offer', () => {
    // Deferred revenue is a monthly rollforward; a 7-day window is meaningless.
    const result = validateScheduleParameters(DEFERRED, { rangeToken: 'last7Days', filters: {} });
    expect(result).toMatchObject({ ok: false });
    expect((result as { reason: string }).reason).toContain('previousMonth');
  });

  it('refuses a window on a report that takes none, and demands none of it', () => {
    expect(validateScheduleParameters(PROJECT_HOURS, { rangeToken: 'last7Days', filters: {} })).toMatchObject({
      ok: false,
    });
    expect(validateScheduleParameters(PROJECT_HOURS, { filters: {} })).toEqual({ ok: true });
  });

  it('demands a window of a report that has one', () => {
    expect(validateScheduleParameters(WORKLOAD, { filters: {} })).toMatchObject({ ok: false });
  });

  it('requires a client exactly when the report is per-client', () => {
    const perClient = findSchedulableReport('spend-by-billing-profile')!;
    expect(validateScheduleParameters(perClient, { rangeToken: 'last7Days', filters: {} })).toMatchObject({
      ok: false,
    });
    expect(
      validateScheduleParameters(perClient, { rangeToken: 'last7Days', clientId: '11111111-1111-4111-8111-111111111111', filters: {} }),
    ).toEqual({ ok: true });
    // A tenant-wide report takes no client: a stored one would be ignored at
    // run time and silently mean nothing.
    expect(
      validateScheduleParameters(WORKLOAD, { rangeToken: 'last7Days', clientId: '11111111-1111-4111-8111-111111111111', filters: {} }),
    ).toMatchObject({ ok: false });
  });
});

describe('parseScheduleInput', () => {
  it('accepts a well-formed payload and resolves its report', () => {
    const result = parseScheduleInput(payload());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.report.reportId).toBe('ticket-workload');
      expect(result.value.sendTime).toBe('07:00');
      expect(result.value.formats).toEqual({ pdf: true, csv: false });
    }
  });

  it('refuses an unknown report', () => {
    const result = parseScheduleInput(payload({ reportId: 'unknown-report' }));
    expect(result).toMatchObject({ ok: false });
    expect((result as { reason: string }).reason).toContain('Unknown report');
  });

  it('refuses a cadence finer than weekly or monthly', () => {
    expect(parseScheduleInput(payload({ recurrence: { frequency: 'daily', interval: 1 } }))).toMatchObject({
      ok: false,
    });
  });

  it('refuses an impossible weekday or month day', () => {
    expect(parseScheduleInput(payload({ recurrence: { frequency: 'weekly', weekday: 8 } }))).toMatchObject({
      ok: false,
    });
    expect(parseScheduleInput(payload({ recurrence: { frequency: 'monthly', day: 32 } }))).toMatchObject({
      ok: false,
    });
    expect(parseScheduleInput(payload({ recurrence: { frequency: 'monthly', day: 'last' } })).ok).toBe(true);
  });

  it('refuses a send time that is not a 24-hour HH:MM', () => {
    for (const sendTime of ['7:00', '25:00', '07:60', 'noon', '07:00:00']) {
      expect(parseScheduleInput(payload({ sendTime })), sendTime).toMatchObject({ ok: false });
    }
  });

  it('refuses a schedule with no attachment format', () => {
    expect(parseScheduleInput(payload({ formats: { pdf: false, csv: false } }))).toMatchObject({ ok: false });
  });

  it('refuses a schedule with no recipient at all', () => {
    expect(parseScheduleInput(payload({ recipients: { userIds: [], contactIds: [] } }))).toMatchObject({
      ok: false,
    });
  });

  it('refuses a blank name', () => {
    expect(parseScheduleInput(payload({ name: '   ' }))).toMatchObject({ ok: false });
  });
});

describe('pause policy constants', () => {
  it('names a reason for every way the system stops a schedule', () => {
    expect(PAUSED_REASONS).toEqual([
      'manual',
      'report_missing',
      'owner_missing',
      'owner_inactive',
      'owner_lost_permission',
      'owner_lost_client_access',
      'tier_not_included',
      'product_not_included',
      'owner_refused_mid_run',
      'too_many_failures',
    ]);
  });

  it('bounds retries so a broken schedule cannot mail forever', () => {
    expect(MAX_CONSECUTIVE_FAILURES).toBeGreaterThan(0);
    expect(MAX_CONSECUTIVE_FAILURES).toBeLessThanOrEqual(10);
  });
});

it('validates the declared filter keys and types rather than storing arbitrary parameters', () => {
  expect(parseScheduleInput(payload({ parameters: { rangeToken: 'last7Days', filters: { clientId: 'injected' } } })))
    .toMatchObject({ ok: false, problem: 'invalid_payload' });
  const report = findSchedulableReport('spend-by-billing-profile')!;
  const parameters = { rangeToken: 'last7Days' as const, clientId: '11111111-1111-4111-8111-111111111111', filters: { compare: true } };
  expect(validateScheduleParameters(report, parameters)).toEqual({ ok: true });
  expect(validateScheduleParameters(report, { ...parameters, filters: { compare: 'yes' } })).toMatchObject({ ok: false });
});

it('normalizes repeated recipient UUIDs before saving', () => {
  const id = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
  const parsed = parseScheduleInput(payload({ recipients: { userIds: [id, id.toUpperCase()], contactIds: [id, id] } }));
  expect(parsed).toMatchObject({ ok: true, value: { recipients: { userIds: [id], contactIds: [id] } } });
});
