import { describe, expect, it } from 'vitest';
import {
  buildSlaDeadlineExplanation,
  buildSlaEffectiveInputsSnapshot,
  type SlaExplanationAuditRow,
  type SlaExplanationTicketState,
} from '../slaDeadlineExplanation';

const POLICY = { sla_policy_id: 'policy-1', policy_name: 'Gold' };
const TARGET = { priority_id: 'prio-high', response_time_minutes: 60, resolution_time_minutes: 480 };
const SCHEDULE = {
  schedule_id: 'sched-1',
  schedule_name: 'Sydney office',
  timezone: 'Australia/Sydney',
  is_24x7: false,
  entries: [
    { day_of_week: 2, start_time: '09:00:00', end_time: '17:00:00', is_enabled: true },
    { day_of_week: 1, start_time: '09:00:00', end_time: '17:00:00', is_enabled: true },
  ],
  holidays: [{ holiday_date: '2026-12-25', holiday_name: 'Christmas', is_recurring: true }],
};

const STARTED = '2026-11-02T22:00:00.000Z';
const RESPONSE_DUE = '2026-11-02T23:00:00.000Z';
const RESOLUTION_DUE = '2026-11-03T06:00:00.000Z';

let seq = 0;
function row(event_type: string, created_at: string, event_data: Record<string, unknown>): SlaExplanationAuditRow {
  seq += 1;
  return { log_id: `log-${seq}`, event_type, created_at, event_data };
}

function startedRow(extra: Record<string, unknown> = {}): SlaExplanationAuditRow {
  return row('sla_started', STARTED, {
    policy_id: 'policy-1',
    policy_name: 'Gold',
    priority_id: 'prio-high',
    response_target_minutes: 60,
    resolution_target_minutes: 480,
    response_due_at: RESPONSE_DUE,
    resolution_due_at: RESOLUTION_DUE,
    effective_inputs: buildSlaEffectiveInputsSnapshot(POLICY, TARGET, SCHEDULE, new Date(STARTED)),
    ...extra,
  });
}

function ticket(overrides: Partial<SlaExplanationTicketState> = {}): SlaExplanationTicketState {
  return {
    ticket_id: 'ticket-1',
    sla_policy_id: 'policy-1',
    sla_started_at: STARTED,
    sla_response_due_at: RESPONSE_DUE,
    sla_response_at: null,
    sla_response_met: null,
    sla_resolution_due_at: RESOLUTION_DUE,
    sla_resolution_at: null,
    sla_resolution_met: null,
    sla_paused_at: null,
    sla_total_pause_minutes: 0,
    ...overrides,
  };
}

const NOW = new Date('2026-11-02T22:30:00.000Z');

describe('buildSlaEffectiveInputsSnapshot', () => {
  it('captures the policy, target and a normalized copy of the schedule', () => {
    const snapshot = buildSlaEffectiveInputsSnapshot(POLICY, TARGET, SCHEDULE, new Date(STARTED), 15);
    expect(snapshot).toMatchObject({
      version: 1,
      policy_id: 'policy-1',
      policy_name: 'Gold',
      priority_id: 'prio-high',
      response_target_minutes: 60,
      resolution_target_minutes: 480,
      calculated_from: STARTED,
      pause_minutes_applied: 15,
    });
    expect(snapshot.schedule.timezone).toBe('Australia/Sydney');
    expect(snapshot.schedule.entries).toEqual([
      { day_of_week: 1, start_time: '09:00', end_time: '17:00', is_enabled: true },
      { day_of_week: 2, start_time: '09:00', end_time: '17:00', is_enabled: true },
    ]);
    expect(snapshot.schedule.holidays).toEqual([
      { holiday_date: '2026-12-25', holiday_name: 'Christmas', is_recurring: true },
    ]);
  });
});

describe('buildSlaDeadlineExplanation', () => {
  it('T001: reports the recorded inputs and deadline, not the policy as configured today', () => {
    // The policy has since been renamed; its schedule and targets were edited
    // too, but the builder is never handed them.
    const explanation = buildSlaDeadlineExplanation({
      ticket: ticket(),
      auditRows: [startedRow()],
      currentPolicy: { policyId: 'policy-1', policyName: 'Gold (revised 2027)' },
      now: NOW,
    });

    for (const phase of ['response', 'resolution'] as const) {
      const account = explanation.phases[phase];
      expect(account.inputs?.policyName).toBe('Gold');
      expect(account.inputs?.schedule?.timezone).toBe('Australia/Sydney');
      expect(account.inputs?.schedule?.schedule_name).toBe('Sydney office');
      expect(account.gaps).toEqual([]);
      expect(account.discrepancies).toEqual([]);
    }
    expect(explanation.phases.response.inputs?.targetMinutes).toBe(60);
    expect(explanation.phases.response.inputs?.calculatedDueAt).toBe(RESPONSE_DUE);
    expect(explanation.phases.response.recordedDueAt).toBe(RESPONSE_DUE);
    expect(explanation.phases.resolution.inputs?.targetMinutes).toBe(480);
    expect(explanation.phases.resolution.recordedDueAt).toBe(RESOLUTION_DUE);
    expect(explanation.currentPolicy?.policyName).toBe('Gold (revised 2027)');
    expect(explanation.gaps).toEqual([]);
    expect(explanation.discrepancies).toEqual([]);
  });

  it('T002: a met response and a paused resolution each carry their own evidence', () => {
    const respondedAt = '2026-11-02T22:20:00.000Z';
    const firstPause = '2026-11-02T22:40:00.000Z';
    const firstResume = '2026-11-02T23:10:00.000Z';
    const secondPause = '2026-11-03T01:00:00.000Z';
    const shiftedResolutionDue = '2026-11-03T06:30:00.000Z';

    const explanation = buildSlaDeadlineExplanation({
      ticket: ticket({
        sla_response_at: respondedAt,
        sla_response_met: true,
        sla_resolution_due_at: shiftedResolutionDue,
        sla_paused_at: secondPause,
        sla_total_pause_minutes: 30,
      }),
      // Deliberately out of order: the builder sorts.
      auditRows: [
        row('sla_paused', secondPause, { paused_at: secondPause, reason: 'awaiting_client' }),
        startedRow(),
        row('sla_resumed', firstResume, {
          resumed_at: firstResume,
          paused_at: firstPause,
          pause_duration_minutes: 30,
          new_total_pause_minutes: 30,
          due_dates_shifted: true,
        }),
        row('response_recorded', respondedAt, { responded_at: respondedAt, due_at: RESPONSE_DUE, met: true }),
        row('sla_paused', firstPause, { paused_at: firstPause, reason: 'status_pause' }),
        row('sla_response_completed', respondedAt, { met: true }),
      ],
      now: new Date('2026-11-03T02:00:00.000Z'),
    });

    const { response, resolution } = explanation.phases;

    expect(response.outcome).toBe('met');
    expect(response.completedAt).toBe(respondedAt);
    // Both pauses began after the response was in: they are not this clock's.
    expect(response.pauses).toEqual([]);
    expect(response.recordedDueAt).toBe(RESPONSE_DUE);
    expect(response.discrepancies).toEqual([]);
    expect(response.inputs?.schedule?.timezone).toBe('Australia/Sydney');

    expect(resolution.outcome).toBe('paused');
    expect(resolution.pauses).toEqual([
      { pausedAt: firstPause, resumedAt: firstResume, minutes: 30, reason: 'status_pause', shiftedDeadline: true },
      { pausedAt: secondPause, resumedAt: null, minutes: null, reason: 'awaiting_client', shiftedDeadline: false },
    ]);
    // Start deadline plus the 30 minute resume shift equals the ticket's deadline.
    expect(resolution.dueChanges.map((change) => change.dueAt)).toEqual([RESOLUTION_DUE, shiftedResolutionDue]);
    expect(resolution.discrepancies).toEqual([]);
    expect(resolution.inputs?.schedule?.timezone).toBe('Australia/Sydney');

    expect(explanation.discrepancies).toEqual([]);
    expect(explanation.events.map((event) => event.type)).toEqual([
      'sla_started',
      'response_recorded',
      'sla_response_completed',
      'sla_paused',
      'sla_resumed',
      'sla_paused',
    ]);
    expect(explanation.events.find((event) => event.type === 'response_recorded')?.phase).toBe('response');
  });

  it('T003: a legacy start event without a schedule is reported as a gap, not filled in', () => {
    const explanation = buildSlaDeadlineExplanation({
      ticket: ticket(),
      auditRows: [startedRow({ effective_inputs: undefined })],
      currentPolicy: { policyId: 'policy-1', policyName: 'Gold' },
      now: NOW,
    });

    const { response } = explanation.phases;
    expect(response.inputs?.policyName).toBe('Gold');
    expect(response.inputs?.targetMinutes).toBe(60);
    expect(response.inputs?.schedule).toBeNull();
    expect(response.gaps).toEqual(['schedule_not_recorded']);
    expect(explanation.phases.resolution.gaps).toEqual(['schedule_not_recorded']);
  });

  it('T003: a ticket with SLA fields but no audit events is labelled, and nothing is invented', () => {
    const explanation = buildSlaDeadlineExplanation({
      ticket: ticket({ sla_total_pause_minutes: 45 }),
      auditRows: [],
      currentPolicy: { policyId: 'policy-1', policyName: 'Gold' },
      now: NOW,
    });

    expect(explanation.tracked).toBe(true);
    expect(explanation.gaps).toEqual(['no_audit_events', 'pause_history_missing']);
    expect(explanation.phases.response.inputs).toBeNull();
    expect(explanation.phases.response.gaps).toEqual(['start_event_missing']);
    expect(explanation.phases.response.recordedDueAt).toBe(RESPONSE_DUE);
    expect(explanation.phases.response.outcome).toBe('running');
    // Without events there is nothing to disagree with.
    expect(explanation.discrepancies).toEqual([]);
    expect(explanation.phases.response.discrepancies).toEqual([]);
  });

  it('labels a ticket deadline that the recorded events do not add up to', () => {
    const explanation = buildSlaDeadlineExplanation({
      ticket: ticket({ sla_resolution_due_at: '2026-11-03T09:00:00.000Z' }),
      auditRows: [startedRow()],
      now: NOW,
    });

    expect(explanation.phases.resolution.discrepancies).toEqual([
      {
        kind: 'due_mismatch',
        phase: 'resolution',
        fromEvents: RESOLUTION_DUE,
        onTicket: '2026-11-03T09:00:00.000Z',
      },
    ]);
    expect(explanation.phases.response.discrepancies).toEqual([]);
  });

  it('labels disagreements between ticket pause state, worker outcome and events', () => {
    const pausedAt = '2026-11-02T22:10:00.000Z';
    const respondedAt = '2026-11-02T23:30:00.000Z';
    const explanation = buildSlaDeadlineExplanation({
      ticket: ticket({
        sla_policy_id: 'policy-2',
        sla_response_at: respondedAt,
        sla_response_met: true,
        sla_total_pause_minutes: 10,
      }),
      auditRows: [
        startedRow(),
        row('sla_paused', pausedAt, { paused_at: pausedAt, reason: 'status_pause' }),
        row('response_recorded', respondedAt, { met: false }),
        row('sla_response_completed', respondedAt, { met: false }),
      ],
      now: new Date('2026-11-03T00:00:00.000Z'),
    });

    expect(explanation.discrepancies).toEqual([
      { kind: 'pause_open_in_events_only', pausedAt },
      { kind: 'policy_mismatch', fromEvents: 'policy-1', onTicket: 'policy-2' },
    ]);
    expect(explanation.gaps).toEqual(['pause_history_missing']);
    expect(explanation.phases.response.discrepancies).toEqual([
      { kind: 'outcome_mismatch', phase: 'response', fromEvents: false, onTicket: true },
      { kind: 'worker_outcome_mismatch', phase: 'response', fromWorker: false, onTicket: true },
    ]);
  });

  it('uses the inputs of a later recalculation only for the phase it touched', () => {
    const respondedAt = '2026-11-02T22:20:00.000Z';
    const changedAt = '2026-11-02T22:45:00.000Z';
    const newResolutionDue = '2026-11-03T02:00:00.000Z';
    const urgent = { priority_id: 'prio-urgent', response_time_minutes: 30, resolution_time_minutes: 240 };

    const explanation = buildSlaDeadlineExplanation({
      ticket: ticket({
        sla_response_at: respondedAt,
        sla_response_met: true,
        sla_resolution_due_at: newResolutionDue,
      }),
      auditRows: [
        startedRow(),
        row('response_recorded', respondedAt, { met: true }),
        // JSON drops the undefined response deadline: the response was already in.
        row('priority_changed', changedAt, {
          old_priority_id: 'prio-high',
          new_priority_id: 'prio-urgent',
          new_resolution_due_at: newResolutionDue,
          effective_inputs: buildSlaEffectiveInputsSnapshot(POLICY, urgent, SCHEDULE, new Date(STARTED)),
        }),
      ],
      now: new Date('2026-11-02T23:00:00.000Z'),
    });

    expect(explanation.phases.response.inputs?.sourceEventType).toBe('sla_started');
    expect(explanation.phases.response.inputs?.targetMinutes).toBe(60);
    expect(explanation.phases.response.discrepancies).toEqual([]);
    expect(explanation.phases.resolution.inputs?.sourceEventType).toBe('priority_changed');
    expect(explanation.phases.resolution.inputs?.targetMinutes).toBe(240);
    expect(explanation.phases.resolution.inputs?.priorityId).toBe('prio-urgent');
    expect(explanation.phases.resolution.discrepancies).toEqual([]);
    expect(explanation.discrepancies).toEqual([]);
  });

  it('accepts event_data as JSON text and reports an untracked ticket', () => {
    const asText = startedRow();
    asText.event_data = JSON.stringify(asText.event_data);
    expect(
      buildSlaDeadlineExplanation({ ticket: ticket(), auditRows: [asText], now: NOW }).phases.response.inputs?.policyName,
    ).toBe('Gold');

    const untracked = buildSlaDeadlineExplanation({
      ticket: { ticket_id: 'ticket-2', sla_policy_id: null },
      auditRows: [],
      now: NOW,
    });
    expect(untracked.tracked).toBe(false);
    expect(untracked.gaps).toEqual([]);
    expect(untracked.phases.response.outcome).toBe('no_target');
    expect(untracked.phases.response.gaps).toEqual([]);
  });
});
