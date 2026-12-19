// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom/vitest" />
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildSlaDeadlineExplanation,
  buildSlaEffectiveInputsSnapshot,
} from '@alga-psa/shared/lib/sla/slaDeadlineExplanation';

const getTicketSlaDeadlineExplanation = vi.fn();

vi.mock('../../../actions/ticketBentoActions', () => ({
  getTicketSlaPolicyName: vi.fn(async () => ({ policyName: null })),
  getTicketSlaDeadlineExplanation: (...args: unknown[]) => getTicketSlaDeadlineExplanation(...args),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    i18n: { language: 'en-GB' },
    // Supports both t(key, fallback, options) and t(key, { defaultValue }).
    t: (key: string, fallback?: string | { defaultValue?: string }, options?: Record<string, unknown>) => {
      const text = typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key;
      return text.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
    },
  }),
}));

import { SlaClocksTile } from './SlaClocksTile';

const STARTED = '2026-11-02T22:00:00.000Z'; // 09:00 Tuesday in Sydney
const RESPONSE_DUE = '2026-11-02T23:00:00.000Z';
const RESOLUTION_DUE = '2026-11-03T06:00:00.000Z';
const SHIFTED_RESOLUTION_DUE = '2026-11-03T06:30:00.000Z';
const RESPONDED = '2026-11-02T22:20:00.000Z';
const FIRST_PAUSE = '2026-11-02T22:40:00.000Z';
const FIRST_RESUME = '2026-11-02T23:10:00.000Z';
const SECOND_PAUSE = '2026-11-03T01:00:00.000Z';

const snapshot = buildSlaEffectiveInputsSnapshot(
  { sla_policy_id: 'policy-1', policy_name: 'Gold' },
  { priority_id: 'prio-high', response_time_minutes: 60, resolution_time_minutes: 480 },
  {
    schedule_id: 'sched-1',
    schedule_name: 'Sydney office',
    timezone: 'Australia/Sydney',
    is_24x7: false,
    entries: [1, 2, 3, 4, 5].map((day) => ({ day_of_week: day, start_time: '09:00', end_time: '17:00', is_enabled: true })),
    holidays: [],
  },
  new Date(STARTED),
);

const ticket = {
  ticket_id: 'ticket-1',
  sla_policy_id: 'policy-1',
  sla_started_at: STARTED,
  sla_response_due_at: RESPONSE_DUE,
  sla_response_at: RESPONDED,
  sla_response_met: true,
  sla_resolution_due_at: SHIFTED_RESOLUTION_DUE,
  sla_resolution_at: null,
  sla_resolution_met: null,
  sla_paused_at: SECOND_PAUSE,
  sla_total_pause_minutes: 30,
};

function startedRow(withSnapshot: boolean) {
  return {
    log_id: 'log-start',
    event_type: 'sla_started',
    created_at: STARTED,
    event_data: {
      policy_id: 'policy-1',
      policy_name: 'Gold',
      response_target_minutes: 60,
      resolution_target_minutes: 480,
      response_due_at: RESPONSE_DUE,
      resolution_due_at: RESOLUTION_DUE,
      ...(withSnapshot ? { effective_inputs: snapshot } : {}),
    },
  };
}

const laterRows = [
  { log_id: 'log-resp', event_type: 'response_recorded', created_at: RESPONDED, event_data: { met: true, due_at: RESPONSE_DUE }, triggered_by_name: 'Dana Tech' },
  { log_id: 'log-p1', event_type: 'sla_paused', created_at: FIRST_PAUSE, event_data: { paused_at: FIRST_PAUSE, reason: 'status_pause' } },
  {
    log_id: 'log-r1',
    event_type: 'sla_resumed',
    created_at: FIRST_RESUME,
    event_data: { resumed_at: FIRST_RESUME, paused_at: FIRST_PAUSE, pause_duration_minutes: 30, due_dates_shifted: true },
  },
  { log_id: 'log-p2', event_type: 'sla_paused', created_at: SECOND_PAUSE, event_data: { paused_at: SECOND_PAUSE, reason: 'awaiting_client' } },
];

const explain = (withSnapshot: boolean, ticketOverrides: Record<string, unknown> = {}) =>
  buildSlaDeadlineExplanation({
    ticket: { ...ticket, ...ticketOverrides },
    auditRows: [startedRow(withSnapshot), ...laterRows],
    currentPolicy: { policyId: 'policy-1', policyName: 'Gold v2' },
    now: new Date('2026-11-03T02:00:00.000Z'),
  });

async function openClock(phase: 'response' | 'resolution') {
  render(<SlaClocksTile id="sla" ticket={ticket as any} />);
  fireEvent.click(document.getElementById(`sla-${phase}-explain`)!);
  await waitFor(() => expect(document.getElementById('sla-detail-account')).not.toBeNull());
  return document.getElementById('sla-detail-account')!;
}

beforeEach(() => {
  getTicketSlaDeadlineExplanation.mockReset();
});
afterEach(cleanup);

describe('SLA clock detail view', () => {
  it('T002: the response clock shows its met outcome and recorded inputs in the clock timezone', async () => {
    getTicketSlaDeadlineExplanation.mockResolvedValue(explain(true));
    const account = await openClock('response');

    expect(getTicketSlaDeadlineExplanation).toHaveBeenCalledWith('ticket-1');
    expect(screen.getByText('First response deadline')).toBeInTheDocument();
    expect(document.getElementById('sla-detail-account-timezone-note')).toHaveTextContent(
      'Times are shown in Australia/Sydney, the timezone this clock ran in.',
    );
    expect(document.getElementById('sla-detail-account-policy')).toHaveTextContent('Gold');
    // Today's policy name appears only as labelled context.
    expect(document.getElementById('sla-detail-account-current-policy')).toHaveTextContent('Policy on the ticket today: Gold v2');
    expect(document.getElementById('sla-detail-account-target')).toHaveTextContent('1h');
    expect(document.getElementById('sla-detail-account-business-hours')).toHaveTextContent('Sydney office');
    expect(document.getElementById('sla-detail-account-business-hours')).toHaveTextContent('Mon 09:00–17:00');
    expect(document.getElementById('sla-detail-account-business-hours')).toHaveTextContent('Sun closed');
    expect(document.getElementById('sla-detail-account-timezone')).toHaveTextContent('Australia/Sydney');
    // 22:00Z is 09:00 the next day in Sydney.
    expect(document.getElementById('sla-detail-account-started')).toHaveTextContent('3 Nov 2026, 09:00');
    expect(document.getElementById('sla-detail-account-recorded-due')).toHaveTextContent('3 Nov 2026, 10:00');
    expect(document.getElementById('sla-detail-account-completed')).toHaveTextContent('3 Nov 2026, 09:20');
    expect(document.getElementById('sla-detail-account-outcome')).toHaveTextContent('Met');
    // The pauses began after the response was in.
    expect(document.getElementById('sla-detail-account-pauses')).toHaveTextContent('No pauses were recorded while this clock ran.');
    expect(document.getElementById('sla-detail-account-gaps')).toBeNull();
    expect(document.getElementById('sla-detail-account-discrepancies')).toBeNull();

    const events = within(document.getElementById('sla-detail-account-events')!).getAllByRole('listitem');
    expect(events.map((item) => item.getAttribute('data-event-type'))).toEqual([
      'sla_started',
      'response_recorded',
      'sla_paused',
      'sla_resumed',
      'sla_paused',
    ]);
    expect(events[1]).toHaveTextContent('First response recorded');
    expect(events[1]).toHaveTextContent('by Dana Tech');
    expect(account).toBeInTheDocument();
  });

  it('T002: the resolution clock shows its pauses, resumes and paused outcome', async () => {
    getTicketSlaDeadlineExplanation.mockResolvedValue(explain(true));
    await openClock('resolution');

    expect(screen.getByText('Resolution deadline')).toBeInTheDocument();
    expect(document.getElementById('sla-detail-account-target')).toHaveTextContent('8h');
    expect(document.getElementById('sla-detail-account-outcome')).toHaveTextContent('Paused');
    expect(document.getElementById('sla-detail-account-calculated-due')).toHaveTextContent('3 Nov 2026, 17:00');
    expect(document.getElementById('sla-detail-account-recorded-due')).toHaveTextContent('3 Nov 2026, 17:30');
    expect(document.getElementById('sla-detail-account-completed')).toHaveTextContent('Not yet');

    const pauses = within(document.getElementById('sla-detail-account-pauses')!).getAllByRole('listitem');
    expect(pauses).toHaveLength(2);
    expect(pauses[0]).toHaveTextContent('Paused 3 Nov 2026, 09:40, resumed 3 Nov 2026, 10:10 (30m)');
    expect(pauses[0]).toHaveTextContent('deadline moved back by the same time');
    expect(pauses[1]).toHaveTextContent('Paused 3 Nov 2026, 12:00, not resumed');
    expect(pauses[1]).toHaveTextContent('reason: awaiting_client');

    const events = within(document.getElementById('sla-detail-account-events')!).getAllByRole('listitem');
    // The response event belongs to the other clock.
    expect(events.map((item) => item.getAttribute('data-event-type'))).toEqual([
      'sla_started',
      'sla_paused',
      'sla_resumed',
      'sla_paused',
    ]);
    expect(document.getElementById('sla-detail-account-discrepancies')).toBeNull();
  });

  it('T003: a legacy clock names the evidence that was never recorded', async () => {
    getTicketSlaDeadlineExplanation.mockResolvedValue(explain(false));
    await openClock('resolution');

    const gaps = document.getElementById('sla-detail-account-gaps')!;
    expect(gaps).toHaveTextContent('Missing historical evidence');
    expect(gaps.querySelector('[data-gap="schedule_not_recorded"]')).toHaveTextContent(
      'The business hours and timezone in force were not recorded.',
    );
    expect(document.getElementById('sla-detail-account-business-hours')).toHaveTextContent('Not recorded');
    expect(document.getElementById('sla-detail-account-timezone')).toHaveTextContent('Not recorded');
    expect(document.getElementById('sla-detail-account-timezone-note')).toHaveTextContent(
      'The timezone this clock ran in was not recorded.',
    );
    // What the legacy event did record is still shown.
    expect(document.getElementById('sla-detail-account-policy')).toHaveTextContent('Gold');
    expect(document.getElementById('sla-detail-account-target')).toHaveTextContent('8h');
  });

  it('labels a disagreement between the ticket and its recorded events', async () => {
    getTicketSlaDeadlineExplanation.mockResolvedValue(explain(true, { sla_paused_at: null }));
    await openClock('resolution');

    const discrepancies = document.getElementById('sla-detail-account-discrepancies')!;
    expect(discrepancies).toHaveTextContent('The ticket and its recorded events disagree');
    expect(discrepancies.querySelector('[data-discrepancy="pause_open_in_events_only"]')).toHaveTextContent(
      'with no resume, but the ticket is not paused.',
    );
  });

  it('shows an error instead of an account when the read is refused', async () => {
    getTicketSlaDeadlineExplanation.mockResolvedValue({ permissionError: 'Permission denied: cannot read ticket' });
    render(<SlaClocksTile id="sla" ticket={ticket as any} />);
    fireEvent.click(document.getElementById('sla-response-explain')!);

    await waitFor(() => expect(document.getElementById('sla-detail-error')).not.toBeNull());
    expect(document.getElementById('sla-detail-account')).toBeNull();
  });

  it('says the account is unavailable when the data source withholds it', async () => {
    getTicketSlaDeadlineExplanation.mockResolvedValue(null);
    render(<SlaClocksTile id="sla" ticket={ticket as any} />);
    fireEvent.click(document.getElementById('sla-resolution-explain')!);

    await waitFor(() => expect(document.getElementById('sla-detail-unavailable')).not.toBeNull());
  });
});
