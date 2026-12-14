/*
 * Bounded form of rrule's iterator. The upstream callback runs only for
 * dates which survive all BY* filters, so it cannot bound empty rules. Keep
 * the upstream period algorithm intact and charge each candidate period
 * before evaluating its day set. This code derives from rrule.js by Jakub
 * Roztocil and Lars Schöning.
 *
 * Copyright 2010, Jakub Roztocil <jakub@roztocil.name> and Lars Schöning
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice,
 *    this list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the documentation
 *    and/or other materials provided with the distribution.
 * 3. Neither the name of the author nor the names of its contributors may be
 *    used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE AUTHOR AND CONTRIBUTORS "AS IS" AND ANY
 * EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE AUTHOR OR CONTRIBUTORS BE LIABLE FOR ANY
 * DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
 * (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
 * LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
 * ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
 * SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
import { freqIsDailyOrGreater, Frequency, ParsedOptions } from 'rrule/dist/esm/types.js';
import { combine, fromOrdinal, MAXYEAR } from 'rrule/dist/esm/dateutil.js';
import Iterinfo from 'rrule/dist/esm/iterinfo/index.js';
import { buildTimeset } from 'rrule/dist/esm/parseoptions.js';
import { notEmpty, includes, isPresent } from 'rrule/dist/esm/helpers.js';
import { DateWithZone } from 'rrule/dist/esm/datewithzone.js';
import { buildPoslist } from 'rrule/dist/esm/iter/poslist.js';
import { DateTime, Time } from 'rrule/dist/esm/datetime.js';

export class RecurrencePeriodLimitError extends Error {
  constructor() {
    super('The recurrence requires too much work for this request.');
    this.name = 'RecurrencePeriodLimitError';
  }
}

interface ResultSink {
  accept(date: Date): boolean;
  getValue(): Date[];
}

/** Mirrors the rrule iterator and adds a bound before each candidate period. */
export function iterateRRuleBounded(
  options: ParsedOptions,
  result: ResultSink,
  visitPeriod: () => void,
  seekDate?: Date
): Date[] {
  const { dtstart, freq, interval, until, bysetpos } = options;
  let count = options.count;
  if (count === 0 || interval === 0) return result.getValue();

  const counterDate = DateTime.fromDate(dtstart);
  // Seek daily/weekly periods in their original interval phase. COUNT needs
  // the ordinal at that position: use weekday arithmetic or bounded calendar
  // spans rather than replaying all preceding recurrence periods.
  if (seekDate && (freq === Frequency.DAILY || freq === Frequency.WEEKLY)) {
    const target = DateTime.fromDate(seekDate);
    const utcMidnight = (year: number, month: number, day: number) => {
      const date = new Date(0);
      date.setUTCFullYear(year, month - 1, day);
      date.setUTCHours(0, 0, 0, 0);
      return date.getTime();
    };
    const hasCalendarFilters = [options.bymonth, options.bymonthday, options.bynmonthday, options.byweekno,
      options.byyearday, options.byeaster].some(value => Array.isArray(value) ? value.length > 0 : value != null);
    const weekdays = [...new Set<number>(Array.isArray(options.byweekday) ? options.byweekday : options.byweekday == null ? [] : [options.byweekday])];
    const dailyCountSafe = freq === Frequency.DAILY &&
      [options.byweekno, options.byyearday, options.bynweekday, options.bysetpos].every(value => !value?.length) &&
      options.byeaster == null && buildTimeset(options).length === 1;
    const weeklyCountSafe = freq === Frequency.WEEKLY && !hasCalendarFilters &&
      (options.bysetpos == null || (Array.isArray(options.bysetpos) && options.bysetpos.length === 0));
    if (freq === Frequency.DAILY && (!count || dailyCountSafe)) {
      const days = Math.floor((utcMidnight(target.year, target.month, target.day) - utcMidnight(counterDate.year, counterDate.month, counterDate.day)) / 86400000);
      const periods = Math.max(0, Math.floor(days / interval));
      const start = DateTime.fromDate(dtstart);
      const skippedMatches = count ? countDailyMatchesBefore(start, interval, periods, options, visitPeriod) : 0;
      counterDate.addDaily(periods * interval);
      if (count) count = Math.max(0, count - skippedMatches);
    } else if (freq === Frequency.WEEKLY && (!count || weeklyCountSafe)) {
      const weekStart = (value: DateTime) => {
        const back = ((value.getWeekday() - Number(options.wkst)) % 7 + 7) % 7;
        return utcMidnight(value.year, value.month, value.day - back);
      };
      const periodDays = interval * 7;
      const periods = Math.max(0, Math.floor((weekStart(target) - weekStart(counterDate)) / (periodDays * 86400000)));
      if (count && weeklyCountSafe) {
        const activeWeekdays = weekdays.length
          ? weekdays
          : [counterDate.getWeekday()];
        const firstPeriodBeforeStart = activeWeekdays.filter(day => {
          const firstWeekStart = weekStart(counterDate);
          const candidate = firstWeekStart + (((day - Number(options.wkst)) % 7 + 7) % 7) * 86400000;
          return candidate < utcMidnight(counterDate.year, counterDate.month, counterDate.day);
        }).length;
        const skippedOccurrences = periods > 0 ? periods * activeWeekdays.length - firstPeriodBeforeStart : 0;
        count = Math.max(0, count - skippedOccurrences);
      }
      if (periods > 0) {
        const sought = new Date(weekStart(counterDate) + periods * periodDays * 86400000);
        counterDate.year = sought.getUTCFullYear(); counterDate.month = sought.getUTCMonth() + 1; counterDate.day = sought.getUTCDate();
      }
    }
    if (count === 0) return result.getValue();
  }
  const ii = new Iterinfo(options);
  ii.rebuild(counterDate.year, counterDate.month);
  let timeset = makeTimeset(ii, counterDate, options);

  for (;;) {
    visitPeriod();
    const [dayset, start, end] = ii.getdayset(freq)(counterDate.year, counterDate.month, counterDate.day);
    const filtered = removeFilteredDays(dayset, start, end, ii, options);
    if (notEmpty(bysetpos)) {
      const poslist = buildPoslist(bysetpos, timeset, start, end, ii, dayset);
      for (const res of poslist) {
        if (until && res > until) return result.getValue();
        if (res >= dtstart && !accept(res)) return result.getValue();
      }
    } else {
      for (let j = start; j < end; j++) {
        const currentDay = dayset[j];
        if (!isPresent(currentDay)) continue;
        const date = fromOrdinal(ii.yearordinal + (currentDay as number));
        for (const time of timeset) {
          const res = combine(date, time);
          if (until && res > until) return result.getValue();
          if (res >= dtstart && !accept(res)) return result.getValue();
        }
      }
    }

    counterDate.add(options, filtered);
    if (counterDate.year > MAXYEAR) return result.getValue();
    if (!freqIsDailyOrGreater(freq)) {
      timeset = ii.gettimeset(freq)(counterDate.hour, counterDate.minute, counterDate.second, 0);
    }
    ii.rebuild(counterDate.year, counterDate.month);
  }

  function accept(res: Date): boolean {
    const accepted = result.accept(new DateWithZone(res, options.tzid).rezonedDate());
    if (!accepted) return false;
    if (count) {
      count--;
      if (!count) return false;
    }
    return true;
  }
}

/** Count an arithmetic progression's weekday matches in at most seven steps. */
function countWeekdayPeriods(startWeekday: number, interval: number, periods: number, weekdays: number[]): number {
  if (periods <= 0) return 0;
  if (!weekdays.length) return periods;
  // A step divisible by seven always lands on the same weekday. Every other
  // step visits all seven weekdays before repeating.
  const cycle = interval % 7 === 0 ? 1 : 7;
  const fullCycles = Math.floor(periods / cycle), remainder = periods % cycle;
  let matches = 0;
  for (let index = 0; index < cycle; index++) {
    if (weekdays.includes((startWeekday + index * (interval % 7)) % 7)) {
      matches += fullCycles + (index < remainder ? 1 : 0);
    }
  }
  return matches;
}

// Calendar selectors partition the historical progression into month spans.
// Count each span arithmetically, charging BEFORE examining it. There is no
// uncharged per-day/Gregorian-cycle scan, even when COUNT expired long ago.
function countDailyMatchesBefore(
  start: InstanceType<typeof DateTime>,
  interval: number,
  periods: number,
  options: ParsedOptions,
  visitPeriod: () => void
): number {
  if (periods <= 0) return 0;
  const weekdays = options.byweekday ?? [];
  const startWeekday = start.getWeekday();
  const hasMonthDays = notEmpty(options.bymonthday) || notEmpty(options.bynmonthday);
  if (!notEmpty(options.bymonth) && !hasMonthDays) {
    visitPeriod();
    return countWeekdayPeriods(startWeekday, interval, periods, weekdays);
  }
  const ordinal = (year: number, month: number, day: number) => {
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(0, 0, 0, 0);
    return date.getTime() / 86400000;
  };
  const startDay = ordinal(start.year, start.month, start.day);
  const endDay = startDay + periods * interval;
  const lastYear = new Date((endDay - 1) * 86400000).getUTCFullYear();
  const months = Array.from({ length: 12 }, (_, index) => index + 1)
    .filter(month => !notEmpty(options.bymonth) || options.bymonth.includes(month));
  if (!months.length) return 0;
  let matches = 0;
  for (let year = start.year; year <= lastYear; year++) {
    for (const month of months) {
      const monthStart = ordinal(year, month, 1), monthEnd = ordinal(year, month + 1, 1);
      if (monthEnd <= startDay || monthStart >= endDay) continue;
      visitPeriod();
      if (hasMonthDays) {
        const daysInMonth = monthEnd - monthStart;
        // At most 31 candidates, independent of the stored selector's size.
        for (let day = 1; day <= daysInMonth; day++) {
          if (!options.bymonthday.includes(day) && !options.bynmonthday.includes(day - daysInMonth - 1)) continue;
          const delta = monthStart + day - 1 - startDay;
          if (delta >= 0 && delta < periods * interval && delta % interval === 0 &&
            (!weekdays.length || weekdays.includes((startWeekday + delta) % 7))) matches++;
        }
      } else {
        const first = Math.max(0, Math.ceil((monthStart - startDay) / interval));
        const end = Math.min(periods, Math.ceil((monthEnd - startDay) / interval));
        matches += countWeekdayPeriods(startWeekday, interval, end, weekdays) -
          countWeekdayPeriods(startWeekday, interval, first, weekdays);
      }
      // Once COUNT is exhausted, the exact remaining historical ordinal is
      // irrelevant; the caller will return an empty series immediately.
      if (matches >= options.count!) return matches;
    }
  }
  return matches;
}

function isFiltered(ii: InstanceType<typeof Iterinfo>, currentDay: number, options: ParsedOptions): boolean {
  const { bymonth, byweekno, byweekday, byeaster, bymonthday, bynmonthday, byyearday } = options;
  return ((notEmpty(bymonth) && !includes(bymonth, ii.mmask[currentDay])) ||
    (notEmpty(byweekno) && !ii.wnomask[currentDay]) ||
    (notEmpty(byweekday) && !includes(byweekday, ii.wdaymask[currentDay])) ||
    (notEmpty(ii.nwdaymask) && !ii.nwdaymask[currentDay]) ||
    (byeaster !== null && !includes(ii.eastermask as number[], currentDay)) ||
    ((notEmpty(bymonthday) || notEmpty(bynmonthday)) &&
      !includes(bymonthday, ii.mdaymask[currentDay]) && !includes(bynmonthday, ii.nmdaymask[currentDay])) ||
    (notEmpty(byyearday) &&
      ((currentDay < ii.yearlen && !includes(byyearday, currentDay + 1) && !includes(byyearday, -ii.yearlen + currentDay)) ||
        (currentDay >= ii.yearlen && !includes(byyearday, currentDay + 1 - ii.yearlen) && !includes(byyearday, -ii.nextyearlen + currentDay - ii.yearlen)))));
}

function removeFilteredDays(dayset: (number | null)[], start: number, end: number, ii: InstanceType<typeof Iterinfo>, options: ParsedOptions): boolean {
  let filtered = false;
  for (let dayCounter = start; dayCounter < end; dayCounter++) {
    const currentDay = dayset[dayCounter];
    filtered = isFiltered(ii, currentDay as number, options);
    if (filtered) dayset[currentDay as number] = null;
  }
  return filtered;
}

function makeTimeset(ii: InstanceType<typeof Iterinfo>, counterDate: InstanceType<typeof DateTime>, options: ParsedOptions): Time[] {
  const { freq, byhour, byminute, bysecond } = options;
  if (freqIsDailyOrGreater(freq)) return buildTimeset(options);
  if ((freq >= Frequency.HOURLY && notEmpty(byhour) && !includes(byhour, counterDate.hour)) ||
    (freq >= Frequency.MINUTELY && notEmpty(byminute) && !includes(byminute, counterDate.minute)) ||
    (freq >= Frequency.SECONDLY && notEmpty(bysecond) && !includes(bysecond, counterDate.second))) return [];
  return ii.gettimeset(freq)(counterDate.hour, counterDate.minute, counterDate.second, counterDate.millisecond);
}
