'use client';

import React, { use, useEffect, useMemo, useRef, useState } from 'react';
import { useSchedulingCallbacks } from '@alga-psa/ui/context';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { formatMinutesAsHoursAndMinutes, workedMinutes } from '@alga-psa/core';
import type { TicketTimeEntriesSummary } from '@alga-psa/types';
import { useTicketDataSource } from '../TicketDataSourceContext';

interface TimeLoggedSummaryProps {
  id: string;
  ticketId: string;
  refreshKey?: number;
  /**
   * Server-started summary promise, SHARED with TicketTimeEntries (one query,
   * two consumers). Resolved via React use() — the component suspends into its
   * <Suspense> fallback and skips the mount fetch.
   */
  initialSummary?: Promise<TicketTimeEntriesSummary | null>;
}

interface DayBucket {
  key: string;       // YYYY-MM-DD
  label: string;     // short day label, e.g. "Jun 5"
  minutes: number;
}

const MAX_BARS = 10;

function entryDayKey(entry: { work_date: string | null; start_time: string }): string {
  const raw = entry.work_date || entry.start_time;
  // A date-only string already denotes a calendar day — keep it verbatim.
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw).slice(0, 10);
  // Bucket by the viewer's LOCAL calendar day so an evening entry at a negative
  // UTC offset stays on the day it was logged (matches dayLabel's local parse).
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function dayLabel(key: string, locale: string): string {
  const d = new Date(`${key}T00:00:00`);
  if (Number.isNaN(d.getTime())) return key;
  return d.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
}

/**
 * Headline + per-day mini chart for the "Time logged" tile. Reads the same
 * per-ticket summary the entries list uses, so the two can never disagree.
 */
export function TimeLoggedSummary({ id, ticketId, refreshKey = 0, initialSummary }: TimeLoggedSummaryProps) {
  const { t } = useTranslation('features/tickets');
  const { locale } = useFormatters();
  const { fetchTimeEntriesForTicket: fetchNativeTimeEntries } = useSchedulingCallbacks();
  const fetchTimeEntriesForTicket = useTicketDataSource().time.fetchTimeEntries ?? fetchNativeTimeEntries;
  const initialData = initialSummary ? use(initialSummary) : null;
  const [summary, setSummary] = useState<TicketTimeEntriesSummary | null>(initialData);
  const skipFirstFetch = useRef(Boolean(initialSummary));

  useEffect(() => {
    if (skipFirstFetch.current) {
      skipFirstFetch.current = false;
      return;
    }
    let cancelled = false;
    if (!ticketId) return;
    fetchTimeEntriesForTicket(ticketId)
      .then((result) => {
        if (!cancelled) setSummary(result);
      })
      .catch(() => {
        // The entries list below surfaces fetch errors; the summary just stays empty.
        if (!cancelled) setSummary(null);
      });
    return () => {
      cancelled = true;
    };
  }, [ticketId, refreshKey, fetchTimeEntriesForTicket]);

  const { totalMinutes, entryCount, buckets, maxMinutes } = useMemo(() => {
    const entries = summary?.entries ?? [];
    const byDay = new Map<string, number>();
    let total = 0;
    for (const entry of entries) {
      const key = entryDayKey(entry);
      const minutes = workedMinutes(entry);
      total += minutes;
      byDay.set(key, (byDay.get(key) ?? 0) + minutes);
    }
    const sorted: DayBucket[] = [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-MAX_BARS)
      .map(([key, minutes]) => ({ key, label: dayLabel(key, locale), minutes }));
    return {
      totalMinutes: total,
      entryCount: entries.length,
      buckets: sorted,
      maxMinutes: Math.max(1, ...sorted.map((bucket) => bucket.minutes)),
    };
  }, [summary]);

  if (entryCount === 0) return null;

  return (
    <div id={id} className="mb-block">
      <div className="flex items-baseline gap-toolbar">
        <span className="text-xl font-bold text-[rgb(var(--color-text-900))]">
          {formatMinutesAsHoursAndMinutes(totalMinutes)}
        </span>
        <span className="text-xs text-[rgb(var(--color-text-500))]">
          {t('bento.tiles.acrossEntries', { count: entryCount })}
        </span>
      </div>
      {buckets.length > 1 ? (
        <div
          id={`${id}-chart`}
          role="img"
          aria-label={t('bento.tiles.timeLoggedPerDay', 'Time logged per day: {{details}}', { details: buckets.map((b) => `${b.label} ${formatMinutesAsHoursAndMinutes(b.minutes)}`).join(', ') })}
          className="mt-head flex items-end gap-toolbar h-14"
        >
          {buckets.map((bucket) => (
            <div key={bucket.key} className="flex-1 flex flex-col items-center gap-fact min-w-0" title={`${bucket.label}: ${formatMinutesAsHoursAndMinutes(bucket.minutes)}`}>
              <div
                className="w-full rounded-t-sm bg-[rgb(var(--color-primary-400))]"
                style={{ height: `${Math.max(8, Math.round((bucket.minutes / maxMinutes) * 40))}px` }}
              />
              <span className="text-[9px] leading-none text-[rgb(var(--color-text-400))] truncate max-w-full">
                {bucket.label}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export default TimeLoggedSummary;
