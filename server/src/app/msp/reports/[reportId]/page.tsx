import { validatedReportTimeZone, type ReportDateRange } from '@alga-psa/reporting/actions/reportRange';
import { parseReportLinkContext } from '@alga-psa/reporting/lib/schedulable/reportLinkContext';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import ReportsHub from '@alga-psa/msp-composition/reports/ReportsHub';
import { isValidMonth } from '@alga-psa/reporting/actions/report-actions/deferred-revenue/month';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { loadAccessibleReports } from '@/lib/reportsHubAccess';

interface PageProps {
  params: Promise<{ reportId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const PRESET_DAYS = [7, 30, 90] as const;

/** `?days=` when it names a preset, else the default window. */
function parseDays(raw: string | undefined): 7 | 30 | 90 {
  const parsed = Number(raw);
  return (PRESET_DAYS as readonly number[]).includes(parsed) ? (parsed as 7 | 30 | 90) : 30;
}

/** `?from=&to=` only when both are calendar days, so a half-written link falls back to the preset. */
function parseRange(
  from: string | undefined,
  to: string | undefined,
  zone: string | undefined,
): ReportDateRange | null {
  const timeZone = validatedReportTimeZone(zone);
  const isDay = (value: string | undefined): value is string => !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);
  return isDay(from) && isDay(to) ? { from, to, ...(timeZone ? { timeZone } : {}) } : null;
}

/**
 * `?month=` only when it names a real month.
 *
 * A mangled link would otherwise reach the action and come back as a validation error, which reads as
 * a broken report rather than a broken link; `null` lets the hub open its default month instead.
 */
function parseMonth(raw: string | undefined): string | null {
  return raw && isValidMonth(raw) ? raw : null;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { reportId } = await params;
  const { t } = await getServerTranslation(undefined, 'metadata');
  const reports = await loadAccessibleReports();
  const entry = reports.find((report) => report.id === reportId);

  // An inaccessible report must not even name itself in the tab title.
  if (!entry) {
    return { title: t('msp.reports.title', { defaultValue: 'Reports' }) };
  }

  const { t: tReports } = await getServerTranslation(undefined, 'msp/reports');
  return {
    title: `${tReports(entry.titleKey, { defaultValue: entry.titleDefault })} · ${t('msp.reports.title', { defaultValue: 'Reports' })}`,
  };
}

/**
 * One report, at its own URL, so it can be opened in a new window, bookmarked or pasted to a colleague.
 *
 * A report this viewer may not open 404s — the SAME answer as an id that does not exist — so the route
 * never distinguishes "no such report" from "not for you", and hidden really does mean inaccessible.
 * The window travels in the query string so the link carries the numbers it was read with.
 */
export default async function ReportPage({ params, searchParams }: PageProps) {
  const [{ reportId }, query] = await Promise.all([params, searchParams]);
  const reports = await loadAccessibleReports();

  if (!reports.some((report) => report.id === reportId)) {
    notFound();
  }

  return (
    <ReportsHub
      reports={reports}
      selectedReportId={reportId}
      initialRangeDays={parseDays(firstValue(query.days))}
      initialRange={parseRange(firstValue(query.from), firstValue(query.to), firstValue(query.timeZone))}
      initialMonth={parseMonth(firstValue(query.month))}
      initialClientId={/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(firstValue(query.clientId) ?? '') ? firstValue(query.clientId) : null}
      initialContext={parseReportLinkContext(reportId, firstValue(query.context))}
    />
  );
}
