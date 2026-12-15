/**
 * SLA deadline explanation — a UI-independent evidence model.
 *
 * Explains the response and resolution clocks of one ticket from what was
 * recorded while they ran: the persisted `tickets.sla_*` fields and the rows
 * of `sla_audit_log`. Nothing here recomputes a deadline from the policy or
 * schedule as it is configured today, so a later policy or schedule edit can
 * never change the account.
 *
 * New clocks carry an `effective_inputs` snapshot ({@link SlaEffectiveInputsSnapshot})
 * on the audit events that calculate deadlines. Clocks started before that
 * snapshot existed are reported with explicit gaps instead of guesses, and
 * disagreements between the ticket state and the recorded events are reported
 * as discrepancies.
 *
 * The module is pure (no database, no i18n) so the ticket view, tests and a
 * future policy preview can share it.
 */

export const SLA_EFFECTIVE_INPUTS_VERSION = 1;

export type SlaPhase = 'response' | 'resolution';

export interface SlaEffectiveScheduleEntry {
  day_of_week: number;
  start_time: string;
  end_time: string;
  is_enabled: boolean;
}

export interface SlaEffectiveScheduleHoliday {
  holiday_date: string;
  holiday_name: string;
  is_recurring: boolean;
}

export interface SlaEffectiveSchedule {
  schedule_id: string;
  schedule_name: string;
  timezone: string;
  is_24x7: boolean;
  entries: SlaEffectiveScheduleEntry[];
  holidays: SlaEffectiveScheduleHoliday[];
}

/** Stored as `event_data.effective_inputs` on events that calculate deadlines. */
export interface SlaEffectiveInputsSnapshot {
  version: typeof SLA_EFFECTIVE_INPUTS_VERSION;
  policy_id: string;
  policy_name: string | null;
  priority_id: string | null;
  response_target_minutes: number | null;
  resolution_target_minutes: number | null;
  /** The instant the deadlines were calculated from. */
  calculated_from: string;
  /** Wall-clock pause minutes added to the calculated deadlines. */
  pause_minutes_applied: number;
  schedule: SlaEffectiveSchedule;
}

interface SnapshotPolicyInput {
  sla_policy_id: string;
  policy_name?: string | null;
}

interface SnapshotTargetInput {
  priority_id?: string | null;
  response_time_minutes?: number | null;
  resolution_time_minutes?: number | null;
}

interface SnapshotScheduleInput {
  schedule_id: string;
  schedule_name: string;
  timezone: string;
  is_24x7: boolean;
  entries: Array<{ day_of_week: number; start_time: string; end_time: string; is_enabled: boolean }>;
  holidays?: Array<{ holiday_date: string | Date; holiday_name: string; is_recurring: boolean }>;
}

function holidayDateString(value: string | Date): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/** Capture the inputs a deadline calculation actually used. */
export function buildSlaEffectiveInputsSnapshot(
  policy: SnapshotPolicyInput,
  target: SnapshotTargetInput,
  schedule: SnapshotScheduleInput,
  calculatedFrom: Date,
  pauseMinutesApplied = 0,
): SlaEffectiveInputsSnapshot {
  return {
    version: SLA_EFFECTIVE_INPUTS_VERSION,
    policy_id: policy.sla_policy_id,
    policy_name: policy.policy_name ?? null,
    priority_id: target.priority_id ?? null,
    response_target_minutes: target.response_time_minutes ?? null,
    resolution_target_minutes: target.resolution_time_minutes ?? null,
    calculated_from: calculatedFrom.toISOString(),
    pause_minutes_applied: pauseMinutesApplied,
    schedule: {
      schedule_id: schedule.schedule_id,
      schedule_name: schedule.schedule_name,
      timezone: schedule.timezone,
      is_24x7: schedule.is_24x7 === true,
      entries: schedule.entries
        .map((entry) => ({
          day_of_week: entry.day_of_week,
          start_time: String(entry.start_time).slice(0, 5),
          end_time: String(entry.end_time).slice(0, 5),
          is_enabled: entry.is_enabled === true,
        }))
        .sort((a, b) => a.day_of_week - b.day_of_week || a.start_time.localeCompare(b.start_time)),
      holidays: (schedule.holidays ?? [])
        .map((holiday) => ({
          holiday_date: holidayDateString(holiday.holiday_date),
          holiday_name: holiday.holiday_name,
          is_recurring: holiday.is_recurring === true,
        }))
        .sort((a, b) => a.holiday_date.localeCompare(b.holiday_date)),
    },
  };
}

// ---------------------------------------------------------------------------
// Explanation inputs
// ---------------------------------------------------------------------------

type DateLike = string | Date | null | undefined;

export interface SlaExplanationTicketState {
  ticket_id: string;
  sla_policy_id?: string | null;
  sla_started_at?: DateLike;
  sla_response_due_at?: DateLike;
  sla_response_at?: DateLike;
  sla_response_met?: boolean | null;
  sla_resolution_due_at?: DateLike;
  sla_resolution_at?: DateLike;
  sla_resolution_met?: boolean | null;
  sla_paused_at?: DateLike;
  sla_total_pause_minutes?: number | null;
}

export interface SlaExplanationAuditRow {
  log_id: string;
  event_type: string;
  /** jsonb object, or its JSON text. */
  event_data: unknown;
  created_at: string | Date;
  triggered_by?: string | null;
  triggered_by_name?: string | null;
}

export interface SlaExplanationCurrentPolicy {
  policyId: string;
  policyName: string | null;
}

export interface BuildSlaDeadlineExplanationInput {
  ticket: SlaExplanationTicketState;
  /** Any order; the builder sorts chronologically. */
  auditRows: SlaExplanationAuditRow[];
  /** The ticket's policy as configured today. Context only, never used as evidence. */
  currentPolicy?: SlaExplanationCurrentPolicy | null;
  now?: Date;
}

// ---------------------------------------------------------------------------
// Explanation output
// ---------------------------------------------------------------------------

export type SlaEvidenceGap =
  /** No audit events exist for this ticket at all. */
  | 'no_audit_events'
  /** No event records the calculation that produced this clock's deadline. */
  | 'start_event_missing'
  /** The policy name in force was not recorded. */
  | 'policy_name_not_recorded'
  /** The target minutes in force were not recorded. */
  | 'target_not_recorded'
  /** The business hours and timezone in force were not recorded. */
  | 'schedule_not_recorded'
  /** The ticket carries pause time but no pause/resume events explain it. */
  | 'pause_history_missing';

export type SlaDiscrepancy =
  /** Ticket due date differs from the one the recorded events add up to. */
  | { kind: 'due_mismatch'; phase: SlaPhase; fromEvents: string | null; onTicket: string | null }
  /** Ticket outcome differs from the recorded response/resolution event. */
  | { kind: 'outcome_mismatch'; phase: SlaPhase; fromEvents: boolean | null; onTicket: boolean | null }
  /** Ticket outcome differs from what the timer worker recorded. */
  | { kind: 'worker_outcome_mismatch'; phase: SlaPhase; fromWorker: boolean | null; onTicket: boolean | null }
  /** Ticket policy differs from the policy of the last recorded calculation. */
  | { kind: 'policy_mismatch'; fromEvents: string | null; onTicket: string | null }
  /** Events show an unfinished pause but the ticket is not paused. */
  | { kind: 'pause_open_in_events_only'; pausedAt: string }
  /** The ticket is paused but no unfinished pause event exists. */
  | { kind: 'pause_on_ticket_only'; pausedAt: string }
  /** Recorded pause durations do not add up to the ticket's pause total. */
  | { kind: 'pause_total_mismatch'; fromEvents: number; onTicket: number };

export interface SlaClockInputsEvidence {
  /** Audit event the inputs were read from. */
  sourceEventId: string;
  sourceEventType: string;
  recordedAt: string;
  policyId: string | null;
  policyName: string | null;
  priorityId: string | null;
  targetMinutes: number | null;
  /** Null when the event predates schedule capture. */
  schedule: SlaEffectiveSchedule | null;
  /** The deadline that calculation produced for this phase. */
  calculatedDueAt: string | null;
  pauseMinutesApplied: number | null;
}

export interface SlaPauseInterval {
  pausedAt: string;
  /** Null while the pause is still open. */
  resumedAt: string | null;
  minutes: number | null;
  reason: string | null;
  /** Whether the resume moved this phase's deadline. */
  shiftedDeadline: boolean;
}

export interface SlaDueChange {
  eventId: string;
  eventType: string;
  at: string;
  dueAt: string | null;
  /** Minutes added by a resume; null for a recalculation. */
  shiftMinutes: number | null;
}

export type SlaPhaseOutcome = 'met' | 'missed' | 'completed' | 'running' | 'overdue' | 'paused' | 'no_target';

export interface SlaPhaseAccount {
  phase: SlaPhase;
  outcome: SlaPhaseOutcome;
  /** Inputs effective while this phase ran; null when none were recorded. */
  inputs: SlaClockInputsEvidence | null;
  startedAt: string | null;
  /** Deadline stored on the ticket. */
  recordedDueAt: string | null;
  completedAt: string | null;
  met: boolean | null;
  dueChanges: SlaDueChange[];
  pauses: SlaPauseInterval[];
  gaps: SlaEvidenceGap[];
  discrepancies: SlaDiscrepancy[];
}

export interface SlaSourceEvent {
  id: string;
  type: string;
  at: string;
  /** Which clock the event concerns. */
  phase: SlaPhase | 'both';
  actorId: string | null;
  actorName: string | null;
  detail: {
    reason?: string;
    met?: boolean | null;
    dueAt?: string | null;
    responseDueAt?: string | null;
    resolutionDueAt?: string | null;
    pauseMinutes?: number;
    thresholdPercent?: number;
    notificationType?: string;
    level?: number;
    error?: string;
  };
}

export interface SlaDeadlineExplanation {
  ticketId: string;
  generatedAt: string;
  /** False when the ticket has no SLA policy and no SLA history. */
  tracked: boolean;
  phases: Record<SlaPhase, SlaPhaseAccount>;
  /** Every recorded SLA event, oldest first. */
  events: SlaSourceEvent[];
  gaps: SlaEvidenceGap[];
  discrepancies: SlaDiscrepancy[];
  /** Today's policy. Context only: it may differ from what the clocks ran on. */
  currentPolicy: SlaExplanationCurrentPolicy | null;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/** Tolerance when comparing instants written by separate statements. */
const INSTANT_TOLERANCE_MS = 60_000;

const INPUT_EVENT_TYPES = new Set(['sla_started', 'priority_changed', 'sla_policy_changed']);

interface ParsedEvent {
  id: string;
  type: string;
  at: Date;
  data: Record<string, unknown>;
  actorId: string | null;
  actorName: string | null;
  order: number;
}

function toDate(value: DateLike | unknown): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toIso(value: DateLike | unknown): string | null {
  return toDate(value)?.toISOString() ?? null;
}

function parseEventData(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBooleanOrNull(value: unknown): boolean | null | undefined {
  if (typeof value === 'boolean') return value;
  return value === null ? null : undefined;
}

function parseSnapshot(value: unknown): SlaEffectiveInputsSnapshot | null {
  if (value === null || typeof value !== 'object') return null;
  const snapshot = value as Partial<SlaEffectiveInputsSnapshot>;
  const schedule = snapshot.schedule;
  if (!schedule || typeof schedule !== 'object' || typeof schedule.timezone !== 'string') return null;
  return {
    version: SLA_EFFECTIVE_INPUTS_VERSION,
    policy_id: String(snapshot.policy_id ?? ''),
    policy_name: asString(snapshot.policy_name),
    priority_id: asString(snapshot.priority_id),
    response_target_minutes: asNumber(snapshot.response_target_minutes),
    resolution_target_minutes: asNumber(snapshot.resolution_target_minutes),
    calculated_from: String(snapshot.calculated_from ?? ''),
    pause_minutes_applied: asNumber(snapshot.pause_minutes_applied) ?? 0,
    schedule: {
      schedule_id: String(schedule.schedule_id ?? ''),
      schedule_name: String(schedule.schedule_name ?? ''),
      timezone: schedule.timezone,
      is_24x7: schedule.is_24x7 === true,
      entries: Array.isArray(schedule.entries) ? schedule.entries : [],
      holidays: Array.isArray(schedule.holidays) ? schedule.holidays : [],
    },
  };
}

function sameInstant(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a.getTime() - b.getTime()) <= INSTANT_TOLERANCE_MS;
}

/** The deadline an input event calculated for a phase; undefined when it did not touch the phase. */
function calculatedDue(event: ParsedEvent, phase: SlaPhase): Date | null | undefined {
  const key = event.type === 'priority_changed' ? `new_${phase}_due_at` : `${phase}_due_at`;
  const raw = event.data[key];
  if (raw === undefined) return undefined;
  return toDate(raw);
}

function eventPhase(event: ParsedEvent): SlaPhase | 'both' {
  if (event.type === 'response_recorded' || event.type === 'sla_response_completed') return 'response';
  if (
    event.type === 'resolution_recorded' ||
    event.type === 'sla_resolution_completed' ||
    event.type === 'resolution_failed'
  ) {
    return 'resolution';
  }
  const slaType = event.data.sla_type;
  if (slaType === 'response' || slaType === 'resolution') return slaType;
  return 'both';
}

function eventDetail(event: ParsedEvent): SlaSourceEvent['detail'] {
  const { data } = event;
  const detail: SlaSourceEvent['detail'] = {};
  const reason = asString(data.reason);
  if (reason) detail.reason = reason;
  const met = asBooleanOrNull(data.met);
  if (met !== undefined) detail.met = met;
  if (data.due_at !== undefined) detail.dueAt = toIso(data.due_at);
  if (INPUT_EVENT_TYPES.has(event.type)) {
    const response = calculatedDue(event, 'response');
    const resolution = calculatedDue(event, 'resolution');
    if (response !== undefined) detail.responseDueAt = response?.toISOString() ?? null;
    if (resolution !== undefined) detail.resolutionDueAt = resolution?.toISOString() ?? null;
  }
  const pauseMinutes = asNumber(data.pause_duration_minutes);
  if (pauseMinutes !== null) detail.pauseMinutes = pauseMinutes;
  const thresholdPercent = asNumber(data.threshold_percent);
  if (thresholdPercent !== null) detail.thresholdPercent = thresholdPercent;
  const notificationType = asString(data.type);
  if (notificationType) detail.notificationType = notificationType;
  const level = asNumber(data.level) ?? asNumber(data.escalation_level);
  if (level !== null) detail.level = level;
  const error = asString(data.error);
  if (error) detail.error = error;
  return detail;
}

function buildPauseIntervals(events: ParsedEvent[]): Array<SlaPauseInterval & { resumedDate: Date | null }> {
  const intervals: Array<SlaPauseInterval & { resumedDate: Date | null }> = [];
  let open: (SlaPauseInterval & { resumedDate: Date | null }) | null = null;

  for (const event of events) {
    if (event.type === 'sla_paused') {
      // A second pause without a resume leaves the first one unexplained; keep both visible.
      open = {
        pausedAt: toIso(event.data.paused_at) ?? event.at.toISOString(),
        resumedAt: null,
        minutes: null,
        reason: asString(event.data.reason),
        shiftedDeadline: false,
        resumedDate: null,
      };
      intervals.push(open);
    } else if (event.type === 'sla_resumed') {
      const resumedDate = toDate(event.data.resumed_at) ?? event.at;
      const interval: SlaPauseInterval & { resumedDate: Date | null } = open ?? {
        pausedAt: toIso(event.data.paused_at) ?? resumedDate.toISOString(),
        resumedAt: null,
        minutes: null,
        reason: null,
        shiftedDeadline: false,
        resumedDate: null,
      };
      if (!open) intervals.push(interval);
      interval.resumedAt = resumedDate.toISOString();
      interval.resumedDate = resumedDate;
      interval.minutes = asNumber(event.data.pause_duration_minutes);
      interval.shiftedDeadline = event.data.due_dates_shifted === true;
      open = null;
    }
  }

  return intervals;
}

function buildPhaseAccount(
  phase: SlaPhase,
  ticket: SlaExplanationTicketState,
  events: ParsedEvent[],
  pauses: Array<SlaPauseInterval & { resumedDate: Date | null }>,
  now: Date,
): SlaPhaseAccount {
  const recordedDue = toDate(phase === 'response' ? ticket.sla_response_due_at : ticket.sla_resolution_due_at);
  const completed = toDate(phase === 'response' ? ticket.sla_response_at : ticket.sla_resolution_at);
  const met = (phase === 'response' ? ticket.sla_response_met : ticket.sla_resolution_met) ?? null;
  const paused = toDate(ticket.sla_paused_at) !== null;

  /** Whether the phase had already completed at the given instant. */
  const completedBy = (at: Date) => completed !== null && completed.getTime() <= at.getTime();

  // Walk the events, tracking the deadline they add up to and the inputs in force.
  let inputEvent: ParsedEvent | null = null;
  let dueFromEvents: Date | null = null;
  let dueKnown = false;
  const dueChanges: SlaDueChange[] = [];

  for (const event of events) {
    if (INPUT_EVENT_TYPES.has(event.type)) {
      const due = calculatedDue(event, phase);
      // A priority change leaves an already completed phase untouched. (A
      // start or policy change always rewrites both deadlines on the ticket.)
      if (event.type === 'priority_changed' && due === undefined && completedBy(event.at)) continue;
      dueFromEvents = due ?? null;
      dueKnown = true;
      inputEvent = event;
      dueChanges.push({
        eventId: event.id,
        eventType: event.type,
        at: event.at.toISOString(),
        dueAt: dueFromEvents?.toISOString() ?? null,
        shiftMinutes: null,
      });
    } else if (event.type === 'sla_policy_cleared') {
      dueFromEvents = null;
      dueKnown = true;
      dueChanges.push({
        eventId: event.id,
        eventType: event.type,
        at: event.at.toISOString(),
        dueAt: null,
        shiftMinutes: null,
      });
    } else if (event.type === 'sla_resumed') {
      const minutes = asNumber(event.data.pause_duration_minutes) ?? 0;
      const resumedAt = toDate(event.data.resumed_at) ?? event.at;
      if (dueKnown && dueFromEvents && !completedBy(resumedAt) && event.data.due_dates_shifted === true && minutes > 0) {
        dueFromEvents = new Date(dueFromEvents.getTime() + minutes * 60_000);
        dueChanges.push({
          eventId: event.id,
          eventType: event.type,
          at: event.at.toISOString(),
          dueAt: dueFromEvents.toISOString(),
          shiftMinutes: minutes,
        });
      }
    }
  }

  // Inputs
  let inputs: SlaClockInputsEvidence | null = null;
  const gaps: SlaEvidenceGap[] = [];
  if (inputEvent) {
    const snapshot = parseSnapshot(inputEvent.data.effective_inputs);
    const targetKey = `${phase}_target_minutes`;
    const targetMinutes = snapshot
      ? snapshot[`${phase}_target_minutes` as 'response_target_minutes' | 'resolution_target_minutes']
      : asNumber(inputEvent.data[targetKey]);
    const hasTargetEvidence = snapshot !== null || inputEvent.data[targetKey] !== undefined;
    const policyName = snapshot?.policy_name ?? asString(inputEvent.data.policy_name);
    inputs = {
      sourceEventId: inputEvent.id,
      sourceEventType: inputEvent.type,
      recordedAt: inputEvent.at.toISOString(),
      policyId:
        asString(snapshot?.policy_id) ?? asString(inputEvent.data.policy_id) ?? asString(inputEvent.data.new_policy_id),
      policyName,
      priorityId:
        snapshot?.priority_id ?? asString(inputEvent.data.priority_id) ?? asString(inputEvent.data.new_priority_id),
      targetMinutes,
      schedule: snapshot?.schedule ?? null,
      calculatedDueAt: calculatedDue(inputEvent, phase)?.toISOString() ?? null,
      pauseMinutesApplied: snapshot
        ? snapshot.pause_minutes_applied
        : asNumber(inputEvent.data.total_pause_minutes_applied),
    };
    if (!policyName) gaps.push('policy_name_not_recorded');
    if (!hasTargetEvidence) gaps.push('target_not_recorded');
    if (!snapshot) gaps.push('schedule_not_recorded');
  } else if (recordedDue !== null || ticket.sla_policy_id) {
    gaps.push('start_event_missing');
  }

  // Outcome
  let outcome: SlaPhaseOutcome;
  if (met === true) outcome = 'met';
  else if (met === false) outcome = 'missed';
  else if (completed !== null) outcome = 'completed';
  else if (recordedDue === null) outcome = 'no_target';
  else if (paused) outcome = 'paused';
  else if (recordedDue.getTime() < now.getTime()) outcome = 'overdue';
  else outcome = 'running';

  // Discrepancies
  const discrepancies: SlaDiscrepancy[] = [];
  if (dueKnown && !sameInstant(dueFromEvents, recordedDue)) {
    discrepancies.push({
      kind: 'due_mismatch',
      phase,
      fromEvents: dueFromEvents?.toISOString() ?? null,
      onTicket: recordedDue?.toISOString() ?? null,
    });
  }

  const recordedType = `${phase}_recorded`;
  const workerType = `sla_${phase}_completed`;
  const lastRecorded = [...events].reverse().find((event) => event.type === recordedType);
  const lastWorker = [...events].reverse().find((event) => event.type === workerType);
  const recordedMet = lastRecorded ? asBooleanOrNull(lastRecorded.data.met) : undefined;
  if (recordedMet !== undefined && recordedMet !== met) {
    discrepancies.push({ kind: 'outcome_mismatch', phase, fromEvents: recordedMet, onTicket: met });
  }
  const workerMet = lastWorker ? asBooleanOrNull(lastWorker.data.met) : undefined;
  if (workerMet !== undefined && workerMet !== met) {
    discrepancies.push({ kind: 'worker_outcome_mismatch', phase, fromWorker: workerMet, onTicket: met });
  }

  // Pauses that began while this phase was still running.
  const phasePauses = pauses
    .filter((pause) => completed === null || new Date(pause.pausedAt).getTime() < completed.getTime())
    .map(({ resumedDate, ...pause }) => ({
      ...pause,
      shiftedDeadline:
        pause.shiftedDeadline && (completed === null || resumedDate === null || resumedDate.getTime() < completed.getTime()),
    }));

  return {
    phase,
    outcome,
    inputs,
    startedAt: toIso(ticket.sla_started_at),
    recordedDueAt: recordedDue?.toISOString() ?? null,
    completedAt: completed?.toISOString() ?? null,
    met,
    dueChanges,
    pauses: phasePauses,
    gaps,
    discrepancies,
  };
}

/**
 * Build the account of both clocks for one ticket.
 *
 * The caller is responsible for tenant scoping and ticket read access: pass
 * only rows the reader is allowed to see.
 */
export function buildSlaDeadlineExplanation(input: BuildSlaDeadlineExplanationInput): SlaDeadlineExplanation {
  const { ticket } = input;
  const now = input.now ?? new Date();

  const events: ParsedEvent[] = input.auditRows
    .map((row, order) => {
      const at = toDate(row.created_at);
      if (!at) {
        throw new Error(`SLA audit row ${row.log_id} has an invalid created_at`);
      }
      return {
        id: row.log_id,
        type: row.event_type,
        at,
        data: parseEventData(row.event_data),
        actorId: row.triggered_by ?? null,
        actorName: row.triggered_by_name ?? null,
        order,
      };
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order);

  const pauses = buildPauseIntervals(events);
  const phases: Record<SlaPhase, SlaPhaseAccount> = {
    response: buildPhaseAccount('response', ticket, events, pauses, now),
    resolution: buildPhaseAccount('resolution', ticket, events, pauses, now),
  };

  const gaps: SlaEvidenceGap[] = [];
  const discrepancies: SlaDiscrepancy[] = [];
  const ticketPausedAt = toDate(ticket.sla_paused_at);
  const ticketPauseTotal = ticket.sla_total_pause_minutes ?? 0;
  const resumeEvents = events.filter((event) => event.type === 'sla_resumed');

  if (events.length === 0) {
    if (ticket.sla_policy_id) gaps.push('no_audit_events');
  } else {
    const openPause = pauses.length > 0 && pauses[pauses.length - 1].resumedAt === null ? pauses[pauses.length - 1] : null;
    if (openPause && !ticketPausedAt) {
      discrepancies.push({ kind: 'pause_open_in_events_only', pausedAt: openPause.pausedAt });
    }
    if (ticketPausedAt && !openPause) {
      discrepancies.push({ kind: 'pause_on_ticket_only', pausedAt: ticketPausedAt.toISOString() });
    }

    if (resumeEvents.length > 0) {
      const fromEvents = resumeEvents.reduce(
        (total, event) => total + (asNumber(event.data.pause_duration_minutes) ?? 0),
        0,
      );
      if (fromEvents !== ticketPauseTotal) {
        discrepancies.push({ kind: 'pause_total_mismatch', fromEvents, onTicket: ticketPauseTotal });
      }
    }

    const lastInput = [...events].reverse().find(
      (event) => INPUT_EVENT_TYPES.has(event.type) || event.type === 'sla_policy_cleared',
    );
    if (lastInput) {
      const snapshot = parseSnapshot(lastInput.data.effective_inputs);
      const fromEvents =
        lastInput.type === 'sla_policy_cleared'
          ? null
          : asString(snapshot?.policy_id) ?? asString(lastInput.data.policy_id) ?? asString(lastInput.data.new_policy_id);
      const onTicket = ticket.sla_policy_id ?? null;
      // A priority change before policy ids were recorded cannot be compared.
      const comparable = lastInput.type !== 'priority_changed' || fromEvents !== null;
      if (comparable && fromEvents !== onTicket) {
        discrepancies.push({ kind: 'policy_mismatch', fromEvents, onTicket });
      }
    }
  }

  if (ticketPauseTotal > 0 && resumeEvents.length === 0) {
    gaps.push('pause_history_missing');
  }

  return {
    ticketId: ticket.ticket_id,
    generatedAt: now.toISOString(),
    tracked: Boolean(ticket.sla_policy_id) || events.length > 0,
    phases,
    events: events.map((event) => ({
      id: event.id,
      type: event.type,
      at: event.at.toISOString(),
      phase: eventPhase(event),
      actorId: event.actorId,
      actorName: event.actorName,
      detail: eventDetail(event),
    })),
    gaps,
    discrepancies,
    currentPolicy: input.currentPolicy ?? null,
  };
}
