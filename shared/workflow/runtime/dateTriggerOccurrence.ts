import type { DateTriggerSourceId } from '@alga-psa/event-schemas';
import { validateDateTriggerParams, type TicketStatusAgeParams } from './dateTriggerParams';

/**
 * When a date trigger fires, and what its payload says about the date. One definition shared by the
 * scheduler (ee/packages/workflows dateTriggerLauncher) and the Run dialog, so a test payload is
 * built exactly like a real one.
 *
 * Sign convention: `offsetDays` is added to the occurrence date. A trigger set to "30 days before"
 * stores offsetDays = -30 and fires on occursOn - 30 days; "after" is positive; "on the day" is 0.
 */

export type WorkflowDateTriggerSourceId = DateTriggerSourceId;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;

/** YYYY-MM-DD from a date-only or timestamp value, or null. */
export const toIsoDateOnly = (value: unknown): string | null => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  if (typeof value !== 'string') return null;
  const match = ISO_DATE.exec(value.trim());
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
};

const parseIsoDate = (date: string): { year: number; month: number; day: number } | null => {
  const match = ISO_DATE.exec(date);
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
};

const formatUtcDate = (time: number): string => new Date(time).toISOString().slice(0, 10);

/** Calendar-day arithmetic on YYYY-MM-DD (UTC, so daylight saving never moves a day). */
export const addDaysToIsoDate = (date: string, days: number): string | null => {
  const parts = parseIsoDate(date);
  if (!parts || !Number.isFinite(days)) return null;
  return formatUtcDate(Date.UTC(parts.year, parts.month - 1, parts.day + Math.trunc(days)));
};

/** The day a date trigger fires for an occurrence: the occurrence date plus the trigger's offset. */
export const computeDateTriggerFireDate = (occursOn: string, offsetDays: number): string | null =>
  addDaysToIsoDate(occursOn, offsetDays);

/** Whole calendar days from `from` to `to` (YYYY-MM-DD, UTC arithmetic so daylight saving never shifts a day). */
export const daysBetweenIsoDates = (from: string, to: string): number | null => {
  const a = parseIsoDate(from);
  const b = parseIsoDate(to);
  if (!a || !b) return null;
  return Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000);
};

export type StatusAgeOccurrence = {
  /** The date this occurrence is about: the anchor date plus N days, plus k repeat periods. */
  occursOn: string;
  /** 0 for the first firing, k for the k-th repeat. */
  repeatIndex: number;
  /** False while the first occurrence is still in the future (`today` is before anchor + N). */
  due: boolean;
};

/**
 * The occurrence of "ticket has been in a status for N days, repeating every R days".
 *
 * `anchorDate` is the local calendar date the ticket entered its status (or, with "no activity",
 * the date of its last activity if later). First occurrence: anchor + N. With a repeat period R the
 * occurrence is the LATEST k >= 0 with anchor + N + k*R <= today: periods missed (scan outage,
 * workflow published late) collapse to the latest one instead of a burst of catch-ups.
 */
export const computeStatusAgeOccurrence = (params: {
  anchorDate: string;
  days: number;
  repeatEveryDays?: number | null;
  today: string;
}): StatusAgeOccurrence | null => {
  const first = addDaysToIsoDate(params.anchorDate, params.days);
  if (!first || !Number.isInteger(params.days) || params.days < 0) return null;
  const elapsed = daysBetweenIsoDates(first, params.today);
  if (elapsed === null) return null;
  if (elapsed < 0) return { occursOn: first, repeatIndex: 0, due: false };
  const repeat = params.repeatEveryDays;
  if (!repeat || !Number.isInteger(repeat) || repeat < 1) return { occursOn: first, repeatIndex: 0, due: true };
  const repeatIndex = Math.floor(elapsed / repeat);
  const occursOn = addDaysToIsoDate(first, repeatIndex * repeat);
  return occursOn ? { occursOn, repeatIndex, due: true } : null;
};

const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

/**
 * The first yearly anniversary of `anchor` on or after `onOrAfter`. The first-year date itself is
 * not an anniversary, and Feb 29 falls on Feb 28 in other years (the scheduler's rule; see
 * packages/jobs/src/lib/dateTriggers/annual.ts).
 */
export const nextAnnualOccurrenceOnOrAfter = (
  anchor: string,
  onOrAfter: string
): { occursOn: string; years: number } | null => {
  const start = parseIsoDate(anchor);
  const from = parseIsoDate(onOrAfter);
  if (!start || !from) return null;
  for (let year = Math.max(from.year, start.year + 1); year <= from.year + 1; year += 1) {
    const day = Math.min(start.day, daysInMonth(year, start.month));
    const occursOn = formatUtcDate(Date.UTC(year, start.month - 1, day));
    if (occursOn >= onOrAfter) return { occursOn, years: year - start.year };
  }
  return null;
};

type RecordFields = Record<string, unknown>;

export type DateTriggerOccurrence = {
  /** The date the trigger is about (the contract's end date, the anniversary…). */
  occursOn: string;
  /** Payload fields that come with that date for this source. */
  payload: Record<string, unknown>;
};

export type DateTriggerOccurrenceRule = {
  /** The kind of record a run of this source is about (the picker kind of its id field). */
  recordKind: 'client' | 'contract' | 'asset' | 'ticket' | 'license';
  /** Payload field holding the occurrence date itself, when the payload has one. */
  payloadDateField?: string;
  /** The occurrence for a record, as the scheduler would build it; null when the record has no such date. */
  fromRecord: (record: RecordFields, today: string, params?: Record<string, unknown>) => DateTriggerOccurrence | null;
};

/**
 * Per date source: which record it is about and which of the record's dates it fires on. Mirrors the
 * scheduler's queries in packages/jobs/src/lib/dateTriggers/sources/*.
 */
export const DATE_TRIGGER_OCCURRENCE_RULES: Record<WorkflowDateTriggerSourceId, DateTriggerOccurrenceRule> = {
  'client.anniversary': {
    recordKind: 'client',
    fromRecord: (record, today) => {
      const sinceDate = toIsoDateOnly(record.client_since);
      const anchor = sinceDate ?? toIsoDateOnly(record.created_at);
      if (!anchor) return null;
      const next = nextAnnualOccurrenceOnOrAfter(anchor, today);
      if (!next) return null;
      return {
        occursOn: next.occursOn,
        payload: {
          anniversaryDate: next.occursOn,
          yearsAsClient: next.years,
          anniversarySource: sinceDate ? 'client_since' : 'created_at',
        },
      };
    },
  },
  'contract.renewal_decision': {
    recordKind: 'contract',
    fromRecord: (record) => {
      const occursOn = toIsoDateOnly(record.decision_due_date);
      if (!occursOn) return null;
      const endDate = toIsoDateOnly(record.end_date);
      return {
        occursOn,
        payload: {
          decisionDueDate: occursOn,
          ...(endDate ? { endDate } : {}),
          ...(typeof record.renewal_mode === 'string' ? { renewalMode: record.renewal_mode } : {}),
          ...(typeof record.renewal_cycle_key === 'string' ? { renewalCycleKey: record.renewal_cycle_key } : {}),
        },
      };
    },
  },
  'contract.end': {
    recordKind: 'contract',
    payloadDateField: 'endDate',
    fromRecord: (record) => {
      const occursOn = toIsoDateOnly(record.end_date);
      return occursOn ? { occursOn, payload: { endDate: occursOn } } : null;
    },
  },
  'asset.warranty_end': {
    recordKind: 'asset',
    payloadDateField: 'warrantyEndDate',
    fromRecord: (record) => {
      const occursOn = toIsoDateOnly(record.warranty_end_date);
      return occursOn ? { occursOn, payload: { warrantyEndDate: occursOn } } : null;
    },
  },
  'license.expiration': {
    // There is no license record picker in the Run dialog, so no pick ever matches this kind and the
    // dialog degrades to typed fields: the author enters expirationDate/trigger/occursOn by hand.
    // `payloadDateField` still derives occursOn/fireDate from a typed expirationDate. (For a reminder
    // run the author sets occursOn to the reminder date themselves.)
    recordKind: 'license',
    payloadDateField: 'expirationDate',
    fromRecord: (record) => {
      const occursOn = toIsoDateOnly(record.expiration_date);
      return occursOn ? { occursOn, payload: { expirationDate: occursOn, trigger: 'expiration' } } : null;
    },
  },
  'asset.maintenance_due': {
    recordKind: 'asset',
    payloadDateField: 'dueDate',
    // The scheduler fires on the open occurrence's due_date. The Run dialog has no occurrence
    // picker; the asset's own next_maintenance is the closest stand-in for a test payload.
    fromRecord: (record) => {
      const occursOn = toIsoDateOnly(record.next_maintenance ?? record.due_date);
      return occursOn ? { occursOn, payload: { dueDate: occursOn } } : null;
    },
  },
  'asset.checkin_due': {
    recordKind: 'asset',
    payloadDateField: 'dueDate',
    // The scheduler fires per open checkout: a `due` occurrence on the expected check-in date and, when a
    // reminder lead time is set, a `reminder` earlier. The Run dialog has no checkout picker, so a picked
    // asset's open-checkout date stands in for a test payload (the `due` phase).
    fromRecord: (record) => {
      const occursOn = toIsoDateOnly(record.expected_checkin_at ?? record.due_date);
      return occursOn ? { occursOn, payload: { dueDate: occursOn, phase: 'due', daysUntilDue: 0 } } : null;
    },
  },
  'ticket.due_date': {
    recordKind: 'ticket',
    payloadDateField: 'dueDate',
    // The scheduler uses the tenant-local calendar date of the due instant; the Run dialog has no
    // tenant timezone, so the date part of the timestamp is close enough for a test payload.
    fromRecord: (record) => {
      const occursOn = toIsoDateOnly(record.due_date);
      if (!occursOn) return null;
      const dueAt = record.due_date instanceof Date ? record.due_date.toISOString() : String(record.due_date);
      return {
        occursOn,
        payload: {
          // A picked record is a ticket; scheduled-but-not-created occurrences only come from the scan.
          ticketExists: true,
          dueDate: occursOn,
          dueAt,
          ...(typeof record.ticket_id === 'string' ? { ticketId: record.ticket_id } : {}),
          ...(typeof record.ticket_number === 'string' ? { ticketNumber: record.ticket_number } : {}),
          ...(typeof record.title === 'string' ? { title: record.title } : {}),
          ticketOrigin: typeof record.ticket_origin === 'string' ? record.ticket_origin : 'internal',
        },
      };
    },
  },
  'ticket.status_age': {
    recordKind: 'ticket',
    fromRecord: (record, today, params) => {
      const validated = validateDateTriggerParams('ticket.status_age', params);
      if (!validated.ok || !validated.params) return null;
      const { days, repeatEveryDays } = validated.params as unknown as TicketStatusAgeParams;
      // The Run dialog has no tenant timezone; the date part of the timestamp is close enough for a test payload.
      const entered = record.status_changed_at ?? record.entered_at ?? record.created_at;
      const anchorDate = toIsoDateOnly(entered);
      if (!anchorDate) return null;
      const occurrence = computeStatusAgeOccurrence({ anchorDate, days, repeatEveryDays, today });
      if (!occurrence) return null;
      return {
        occursOn: occurrence.occursOn,
        payload: {
          enteredStatusAt: typeof entered === 'string' ? entered : entered instanceof Date ? entered.toISOString() : `${anchorDate}T00:00:00.000Z`,
          daysInStatus: Math.max(0, daysBetweenIsoDates(anchorDate, today) ?? 0),
          repeatIndex: occurrence.repeatIndex,
        },
      };
    },
  },
};

export const isWorkflowDateTriggerSource = (source: unknown): source is WorkflowDateTriggerSourceId =>
  typeof source === 'string' && Object.prototype.hasOwnProperty.call(DATE_TRIGGER_OCCURRENCE_RULES, source);

/**
 * The timing fields of a date-triggered payload, as the scheduler would send them:
 * - occursOn: from the picked record (`record`), else the payload's own date field (endDate…),
 *   else the payload's occursOn;
 * - offsetDays: the trigger's offset;
 * - fireDate: occursOn plus offsetDays.
 * Plus the source fields that come with the record's date (yearsAsClient, decisionDueDate…).
 */
export const deriveDateTriggerTiming = (params: {
  source: WorkflowDateTriggerSourceId;
  offsetDays: number;
  payload: Record<string, unknown>;
  record?: RecordFields | null;
  today: string;
  /** The trigger's `params`, for sources that take them. */
  params?: Record<string, unknown>;
}): Record<string, unknown> => {
  const rule = DATE_TRIGGER_OCCURRENCE_RULES[params.source];
  const occurrence = params.record ? rule.fromRecord(params.record, params.today, params.params) : null;
  const occursOn = occurrence?.occursOn
    ?? (rule.payloadDateField ? toIsoDateOnly(params.payload[rule.payloadDateField]) : null)
    ?? toIsoDateOnly(params.payload.occursOn);
  const fireDate = occursOn ? computeDateTriggerFireDate(occursOn, params.offsetDays) : null;
  return {
    ...(occurrence?.payload ?? {}),
    ...(occursOn ? { occursOn } : {}),
    ...(fireDate ? { fireDate } : {}),
    offsetDays: params.offsetDays,
  };
};
