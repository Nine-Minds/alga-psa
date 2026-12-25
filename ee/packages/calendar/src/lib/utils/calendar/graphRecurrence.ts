import { formatInTimeZone } from 'date-fns-tz';
import { parseCalendarDateTime, toIanaTimeZone } from '@alga-psa/core';
import type { ExternalCalendarEvent } from '@alga-psa/types';
import { convertRecurrenceLinesToPattern, DAY_NAMES, isUnsupportedRecurrence } from './recurrenceConverter';

const GRAPH_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const GRAPH_INDEX = { 1: 'first', 2: 'second', 3: 'third', 4: 'fourth', [-1]: 'last' } as Record<number, string>;

export interface GraphRecurrence {
  pattern: {
    type: string;
    interval: number;
    firstDayOfWeek?: string;
    daysOfWeek?: string[];
    dayOfMonth?: number;
    month?: number;
    index?: string;
  };
  range: {
    type: 'noEnd' | 'numbered' | 'endDate';
    startDate: string;
    recurrenceTimeZone: string;
    numberOfOccurrences?: number;
    endDate?: string;
  };
}

function graphWeekStart(pattern: GraphRecurrence['pattern']) {
  return pattern.firstDayOfWeek?.toLowerCase() ?? 'sunday';
}

/** Keep the native weekly calendar when applying Alga's bounds and exclusions. */
export function withNativeGraphWeekStart(lines: string[], recurrence?: GraphRecurrence | null): string[] {
  if (recurrence?.pattern?.type?.toLowerCase() !== 'weekly') return lines;
  const weekStart = DAY_NAMES[GRAPH_DAYS.indexOf(graphWeekStart(recurrence.pattern))];
  if (!weekStart) throw new Error('Outlook returned an invalid first day of the week');
  return lines.map((line) => {
    const prefix = /^RRULE:/i.exec(line)?.[0] ?? '';
    const parts = line.slice(prefix.length).split(';');
    if (!parts.some((part) => /^FREQ\s*=\s*WEEKLY$/i.test(part.trim()))) return line;
    const retained = parts.filter((part) => !/^WKST\s*=/i.test(part.trim()));
    return `${prefix}${retained.join(';')};WKST=${weekStart}`;
  });
}

export function toGraphRecurrence(start: ExternalCalendarEvent['start'], lines: string[]) {
  const recurrenceTimeZone = start.timeZone || 'UTC';
  const zone = toIanaTimeZone(recurrenceTimeZone) ?? 'UTC';
  const anchor = start.dateTime ? parseCalendarDateTime(start.dateTime, zone) : new Date(`${start.date}T00:00:00Z`);
  const startDate = start.date ?? formatInTimeZone(anchor, zone, 'yyyy-MM-dd');
  const imported = convertRecurrenceLinesToPattern(lines, anchor, zone);
  if (!imported || isUnsupportedRecurrence(imported)) throw new Error('Outlook requires a supported schedule recurrence');
  const { frequency, interval, daysOfWeek, weekStartsOn, weekOfMonth, dayOfMonth, monthOfYear, count, endDate, endDateKind } = imported.pattern;
  const pattern: GraphRecurrence['pattern'] = { type: frequency, interval };
  const days = daysOfWeek?.map((day) => GRAPH_DAYS[day]);
  if ((monthOfYear && frequency !== 'yearly') ||
    (dayOfMonth && (frequency === 'daily' || frequency === 'weekly' || days?.length))) {
    throw new Error('Outlook cannot represent the schedule recurrence filters');
  }
  if (frequency === 'weekly') {
    pattern.firstDayOfWeek = GRAPH_DAYS[weekStartsOn ?? 0];
    pattern.daysOfWeek = days?.length ? days : [formatInTimeZone(anchor, zone, 'EEEE').toLowerCase()];
  } else if (frequency === 'monthly' || frequency === 'yearly') {
    const suffix = frequency === 'monthly' ? 'Monthly' : 'Yearly';
    if (days?.length) {
      if (days.length !== 1 || !weekOfMonth) throw new Error('Outlook requires one ordinal weekday for a relative recurrence');
      pattern.type = `relative${suffix}`;
      pattern.daysOfWeek = days;
      pattern.index = GRAPH_INDEX[weekOfMonth];
    } else {
      pattern.type = `absolute${suffix}`;
      pattern.dayOfMonth = dayOfMonth ?? Number(startDate.slice(8));
    }
    if (frequency === 'yearly') pattern.month = monthOfYear ?? Number(startDate.slice(5, 7));
  } else if (frequency === 'daily' && days?.length) {
    if ((interval ?? 1) !== 1 || weekOfMonth || dayOfMonth || monthOfYear) {
      throw new Error('Outlook cannot represent the schedule recurrence filters');
    }
    pattern.type = 'weekly';
    pattern.interval = 1;
    pattern.daysOfWeek = days;
    pattern.firstDayOfWeek = GRAPH_DAYS[weekStartsOn ?? 0];
  } else if (days?.length || weekOfMonth || dayOfMonth || monthOfYear) {
    throw new Error('Outlook cannot represent the schedule recurrence filters');
  }

  const range: GraphRecurrence['range'] = { type: 'noEnd', startDate, recurrenceTimeZone };
  if (count) {
    range.type = 'numbered';
    range.numberOfOccurrences = count;
  } else if (endDate) {
    range.type = 'endDate';
    if (endDateKind === 'date') {
      range.endDate = new Date(endDate).toISOString().slice(0, 10);
    } else {
      const cutoff = formatInTimeZone(new Date(endDate), zone, "yyyy-MM-dd'T'HH:mm:ss.SSS");
      const time = formatInTimeZone(anchor, zone, 'HH:mm:ss.SSS');
      const day = new Date(`${cutoff.slice(0, 10)}T00:00:00Z`);
      if (cutoff.slice(11) < time) day.setUTCDate(day.getUTCDate() - 1);
      range.endDate = day.toISOString().slice(0, 10);
    }
  }

  return { recurrence: { pattern, range }, exceptions: imported.pattern.occurrenceExceptions ?? [] };
}

export function sameGraphRecurrence(current: GraphRecurrence | null, desired: GraphRecurrence): boolean {
  if (!current?.pattern || !current.range) return false;
  const { pattern, range } = desired;
  return current.pattern.type.toLowerCase() === pattern.type.toLowerCase()
    && current.pattern.interval === pattern.interval
    && (!pattern.firstDayOfWeek
      || (pattern.type.toLowerCase() === 'weekly' && pattern.interval === 1)
      || graphWeekStart(current.pattern) === pattern.firstDayOfWeek.toLowerCase())
    && (current.pattern.daysOfWeek ?? []).slice().sort().join() === (pattern.daysOfWeek ?? []).slice().sort().join()
    && (current.pattern.dayOfMonth || undefined) === pattern.dayOfMonth
    && (current.pattern.month || undefined) === pattern.month
    && (!pattern.index || current.pattern.index === pattern.index)
    && current.range.type.toLowerCase() === range.type.toLowerCase()
    && current.range.startDate === range.startDate
    && (range.type !== 'numbered' || current.range.numberOfOccurrences === range.numberOfOccurrences)
    && (range.type !== 'endDate' || current.range.endDate === range.endDate)
    && toIanaTimeZone(current.range.recurrenceTimeZone ?? 'UTC') === toIanaTimeZone(range.recurrenceTimeZone);
}
