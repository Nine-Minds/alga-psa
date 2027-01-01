// @vitest-environment node

import { describe, expect, it } from 'vitest';
import type { TicketTimelineEntry, TicketTimelineSlaEvent } from '@alga-psa/shared/lib/ticketActivity';

import { describeSlaTimelineEvent, type SlaTimelineTranslator } from './slaTimelineEvents';
import { formatEntries } from '../components/ticket/TicketActivityTimeline';

// Fills the English default the way i18next would, so the assertions read as the UI does.
const t: SlaTimelineTranslator = (_key, fallback, values = {}) =>
  fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(values[name] ?? ''));
const formatInstant = (iso: string) => `<${iso}>`;

const base = { log_id: 'log-1', occurred_at: '2026-11-20T10:00:05.000Z', actor_user_id: null, actor_display_name: null };

const breachAlert: TicketTimelineSlaEvent = {
  ...base, event_type: 'notification_sent', kind: 'alert', phase: 'resolution',
  alert: { type: 'breach', threshold_percent: 100 },
};
const breachedOutcome: TicketTimelineSlaEvent = {
  ...base, log_id: 'log-2', occurred_at: '2026-11-20T11:30:00.000Z', event_type: 'resolution_recorded', kind: 'outcome',
  phase: 'resolution', outcome: { met: false, at: '2026-11-20T11:30:00.000Z', due_at: '2026-11-20T10:00:00.000Z' },
};
const correction: TicketTimelineSlaEvent = {
  ...base, log_id: 'log-3', occurred_at: '2026-11-21T08:00:00.000Z', event_type: 'sla_corrected', kind: 'correction',
  phase: 'resolution', actor_user_id: 'user-1', actor_display_name: 'Sam Manager',
  correction: {
    reason: 'Customer confirmed the fix before the deadline.',
    prior: { met: false, at: '2026-11-20T11:30:00.000Z' },
    corrected: { met: true, at: '2026-11-20T09:45:00.000Z' },
  },
};

describe('describeSlaTimelineEvent', () => {
  it('describes a breach alert and a threshold warning as SLA monitoring events', () => {
    expect(describeSlaTimelineEvent(breachAlert, t, formatInstant)).toEqual({
      kind: 'alert', isCorrection: false, title: 'Resolution SLA breach alert sent', actor: 'SLA monitoring', actorIsUser: false,
      changes: [], reason: null,
    });
    expect(describeSlaTimelineEvent(
      { ...breachAlert, phase: 'response', alert: { type: 'warning', threshold_percent: 75 } }, t, formatInstant,
    ).title).toBe('Response SLA warning sent at 75%');
    expect(describeSlaTimelineEvent({ ...breachAlert, phase: null, alert: { type: null, threshold_percent: null } }, t, formatInstant).title)
      .toBe('SLA alert sent');
  });

  it('describes the outcome the SLA engine recorded', () => {
    expect(describeSlaTimelineEvent(breachedOutcome, t, formatInstant).title).toBe('Resolution SLA recorded as breached');
    expect(describeSlaTimelineEvent({ ...breachedOutcome, outcome: { met: true, at: null, due_at: null } }, t, formatInstant).title)
      .toBe('Resolution SLA recorded as met');
    expect(describeSlaTimelineEvent({ ...breachedOutcome, outcome: { met: null, at: null, due_at: null } }, t, formatInstant).title)
      .toBe('Resolution SLA outcome recorded');
  });

  it('describes a correction with its actor, reason and the before → after of each changed value', () => {
    expect(describeSlaTimelineEvent(correction, t, formatInstant)).toEqual({
      kind: 'correction',
      isCorrection: true,
      title: 'Sam Manager corrected the Resolution SLA',
      actor: 'Sam Manager',
      actorIsUser: true,
      changes: [
        { field: 'Outcome', from: 'Breached', to: 'Met', text: 'Outcome: Breached → Met' },
        {
          field: 'Completed', from: '<2026-11-20T11:30:00.000Z>', to: '<2026-11-20T09:45:00.000Z>',
          text: 'Completed: <2026-11-20T11:30:00.000Z> → <2026-11-20T09:45:00.000Z>',
        },
      ],
      reason: 'Customer confirmed the fix before the deadline.',
    });
  });

  it('lists only the values a correction changed and names an unset value', () => {
    const described = describeSlaTimelineEvent({
      ...correction,
      actor_display_name: null,
      correction: {
        reason: 'Deadline was entered wrongly.',
        prior: { met: false, due_at: null },
        corrected: { met: false, due_at: '2026-11-20T12:00:00.000Z' },
      },
    }, t, formatInstant);
    expect(described.actor).toBe('A user');
    expect(described.changes.map((change) => change.text)).toEqual(['Due: Not set → <2026-11-20T12:00:00.000Z>']);
  });
});

describe('formatEntries with SLA events', () => {
  const entry = (slaEvent: TicketTimelineSlaEvent): TicketTimelineEntry =>
    ({ type: 'sla_event', occurredAt: slaEvent.occurred_at, sortId: slaEvent.log_id, slaEvent });

  it('renders the alert, the outcome and the correction as separate rows that keep their order', () => {
    const rows = formatEntries(
      [entry(breachAlert), entry(breachedOutcome), entry(correction)],
      undefined,
      (key, options) => t(key, options.defaultValue, options),
      formatInstant,
    );

    expect(rows.map((row) => [row.entryType, row.eventType, row.title, row.actor, row.actorType])).toEqual([
      ['sla_event', 'notification_sent', 'Resolution SLA breach alert sent', 'SLA monitoring', 'system'],
      ['sla_event', 'resolution_recorded', 'Resolution SLA recorded as breached', 'SLA monitoring', 'system'],
      ['sla_event', 'sla_corrected', 'Sam Manager corrected the Resolution SLA', 'Sam Manager', 'user'],
    ]);
    expect(rows[0].subtitle).toBeUndefined();
    expect(rows[2].subtitle).toBe(
      'Outcome: Breached → Met · Completed: <2026-11-20T11:30:00.000Z> → <2026-11-20T09:45:00.000Z>'
      + ' · Reason: Customer confirmed the fix before the deadline.',
    );
    expect(new Set(rows.map((row) => row.key)).size).toBe(3);
  });
});
