'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  Clock3,
  ExternalLink,
  FileBarChart,
  Gauge,
  Ghost,
  HandCoins,
  type LucideIcon,
  Mail,
  Package,
  Percent,
  Search,
  ShieldCheck,
  Smile,
  Target,
  Timer,
  TrendingUp,
  Users,
  Wallet,
} from 'lucide-react';
import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  type ReportCatalogEntry,
  type ReportIconName,
} from '@alga-psa/reporting/catalog';
import {
  checkReportDateRange,
  REPORT_RANGE_PROBLEMS,
} from '@alga-psa/reporting/actions/reportRange';
import { defaultReportMonth } from '@alga-psa/reporting/actions/report-actions/deferred-revenue/month';
import type {
  ReportDateRange,
  ReportRangeDays,
  ReportRangeEcho,
  ReportRangeInput,
} from '@alga-psa/reporting/actions/helpdeskReportActions';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { CsvExportButton } from '@alga-psa/ui/components/CsvExportButton';
import { DateRangePicker, formatLocalYMD, type DateRange } from '@alga-psa/ui/components/DateRangePicker';
import { Input } from '@alga-psa/ui/components/Input';
import { MonthSelect } from '@alga-psa/ui/components/MonthSelect';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { LoadingReport } from './reportPrimitives';
import { ReportCsvProvider, type CsvBuilder } from '@alga-psa/ui/lib/reportCsv';
import { rangeSubtitle, useFormatDay, useFormatMonth } from './modules/reportShared';
import { serializeReportLinkContext, type ReportLinkContext } from '@alga-psa/reporting/lib/schedulable/reportLinkContext';
import { reportModuleFor } from './reportModules';
import { getReportScheduleCapabilities } from '@alga-psa/reporting/actions/reportScheduleActions';
import { isSchedulableReport } from '@alga-psa/reporting/lib/schedulable/catalog';
import ScheduleReportDialog from './ScheduleReportDialog';
import ScheduledReportsList from './ScheduledReportsList';

const ICONS: Record<ReportIconName, LucideIcon> = {
  'bar-chart': BarChart3,
  timer: Timer,
  mail: Mail,
  clock: Clock3,
  users: Users,
  gauge: Gauge,
  target: Target,
  'file-bar-chart': FileBarChart,
  'hand-coins': HandCoins,
  percent: Percent,
  package: Package,
  ghost: Ghost,
  'shield-check': ShieldCheck,
  smile: Smile,
  'trending-up': TrendingUp,
  wallet: Wallet,
};

export interface ReportsHubProps {
  /**
   * Only the reports this viewer may open. The server filtered the catalog before rendering, so this is
   * both the list and the search corpus — a report they cannot open is not named anywhere on the page.
   */
  reports: ReportCatalogEntry[];
  selectedReportId: string;
  initialRangeDays: ReportRangeDays;
  initialRange: ReportDateRange | null;
  initialMonth: string | null;
  initialClientId?: string | null;
  initialContext?: ReportLinkContext;
}

/**
 * The reports hub: every report in one place, each at its own URL.
 *
 * Master-detail, so the selected report sits beside the list instead of below it — the complaint that
 * started this was having to scroll past every card to reach the one report you wanted. The window
 * lives in the query string, so the address bar always describes what is on screen and a link to it
 * carries the same numbers to whoever you send it to.
 */
export default function ReportsHub({
  reports,
  selectedReportId,
  initialRangeDays,
  initialRange,
  initialMonth,
  initialClientId = null,
  initialContext,
}: ReportsHubProps) {
  const { t } = useTranslation('msp/reports');
  const formatDay = useFormatDay();
  const formatMonth = useFormatMonth();

  const [clientId, setClientId] = useState<string | null>(initialClientId);
  const [contextState, setContextState] = useState({ reportId: selectedReportId, source: initialContext, value: initialContext });
  const context = contextState.reportId === selectedReportId && contextState.source === initialContext
    ? contextState.value : initialContext;
  const setContext = useCallback((value: ReportLinkContext) => {
    setContextState({ reportId: selectedReportId, source: initialContext, value });
  }, [selectedReportId, initialContext]);
  const [search, setSearch] = useState('');
  const [rangeDays, setRangeDays] = useState<ReportRangeDays>(initialRangeDays);
  const [customRange, setCustomRange] = useState<DateRange>(
    initialRange
      ? { from: new Date(`${initialRange.from}T00:00:00`), to: new Date(`${initialRange.to}T00:00:00`) }
      : { from: undefined, to: undefined },
  );
  // No month in the link: the last complete one, the same month the report opens on its own screen.
  // A roll-up of a month still in progress is a partial figure nobody asked for.
  const [month, setMonth] = useState<string>(initialMonth ?? defaultReportMonth());
  const [csvBuilder, setCsvBuilder] = useState<CsvBuilder | null>(null);
  const [loadedWindow, setLoadedWindow] = useState<ReportRangeEcho | null>(null);
  const [canPrint, setCanPrint] = useState(false);
  const paneRef = useRef<HTMLDivElement | null>(null);
  // The viewer's today, fixed for the life of the page.
  const [today] = useState(() => new Date());

  const selected = useMemo(
    () => reports.find((report) => report.id === selectedReportId) ?? reports[0],
    [reports, selectedReportId],
  );

  const [scheduleCapabilities, setScheduleCapabilities] = useState<{ reportId: string; canRead: boolean; canCreate: boolean } | null>(null);
  const [schedulingReportId, setSchedulingReportId] = useState<string | null>(null);
  const [schedulesVersion, setSchedulesVersion] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setSchedulingReportId(null);
    setScheduleCapabilities(null);
    if (selected) {
      void getReportScheduleCapabilities(selected.id).then((result) => {
        if (!cancelled && 'canRead' in result) {
          setScheduleCapabilities({ reportId: selected.id, ...result });
        }
      }).catch(() => { /* Fail closed; the report remains available to read. */ });
    }
    return () => { cancelled = true; };
  }, [selected?.id]);
  const canSchedule = selected && scheduleCapabilities?.reportId === selected.id
    && scheduleCapabilities.canCreate && isSchedulableReport(selected.id);

  // Half a range filters nothing, so the preset stays in charge until both bounds are picked, and a
  // complete span the report cannot cover is not sent at all.
  const customPick = useMemo(() => {
    if (!(customRange.from && customRange.to)) return null;
    const picked: ReportDateRange = { from: formatLocalYMD(customRange.from), to: formatLocalYMD(customRange.to) };
    if (initialRange?.from === picked.from && initialRange.to === picked.to && initialRange.timeZone) {
      picked.timeZone = initialRange.timeZone;
    }
    const todayYmd = picked.timeZone
      ? new Intl.DateTimeFormat('sv-SE', { timeZone: picked.timeZone }).format(today)
      : formatLocalYMD(today);
    return { range: picked, problem: checkReportDateRange(picked, todayYmd) };
  }, [customRange, today, initialRange]);
  const customProblem = customPick?.problem ? REPORT_RANGE_PROBLEMS[customPick.problem] : null;

  const range = useMemo<ReportRangeInput>(
    () => (customPick && !customPick.problem ? customPick.range : rangeDays),
    [customPick, rangeDays],
  );

  const rangeMode = selected?.rangeMode ?? 'none';

  /**
   * The window on screen, as a query string.
   *
   * One expression for all three places a URL is built — the address bar, the pop-out and the side
   * list — so a report popped out or picked from the list opens on the window being read rather than
   * back at the default. A report whose mode ignores a parameter simply does not receive it.
   */
  const windowQuery = useMemo(() => {
    const params = new URLSearchParams();
    if (rangeMode === 'days') {
      if (customPick && !customPick.problem) {
        params.set('from', customPick.range.from);
        params.set('to', customPick.range.to);
        if (customPick.range.timeZone) params.set('timeZone', customPick.range.timeZone);
      } else if (rangeDays !== 30) {
        params.set('days', String(rangeDays));
      }
    } else if (rangeMode === 'monthly' && month) {
      params.set('month', month);
    }
    const query = params.toString();
    return query ? `?${query}` : '';
  }, [rangeMode, rangeDays, customPick, month]);

  const hrefFor = useCallback((reportId: string) => {
    const query = new URLSearchParams(windowQuery);
    if (reportId === 'client-service-summary' && clientId) query.set('clientId', clientId);
    const serialized = reportId === selectedReportId ? serializeReportLinkContext(context) : undefined;
    if (serialized) query.set('context', serialized);
    return `/msp/reports/${reportId}${query.size ? `?${query}` : ''}`;
  }, [windowQuery, clientId, context, selectedReportId]);

  // Keep the URL describing what is on screen, so the address bar is always a shareable link to it.
  useEffect(() => {
    if (!selected) return;
    const next = hrefFor(selected.id);
    if (`${window.location.pathname}${window.location.search}` !== next) {
      // history.replaceState rather than router.replace: the window lives in client state, so a soft
      // navigation would re-run the route's access resolution and remount the report to arrive at the
      // same screen. The address bar still carries a shareable link.
      window.history.replaceState(window.history.state, '', next);
    }
  }, [selected, hrefFor]);

  // A fresh report (or window) has not loaded anything yet, so there is nothing to export.
  useEffect(() => {
    setLoadedWindow(null);
    setCsvBuilder(null);
  }, [selectedReportId, range, month, clientId]);

  // Print is only offered once the mounted report has rendered a print region. The print stylesheet
  // keeps nothing outside one, so Print over a report that has none prints a blank sheet — and a
  // report renders its region when its payload lands, which is why this watches rather than asks once.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const look = () =>
      setCanPrint(!!pane.querySelector('[data-print-region], .app-print-root, .ua-print-root'));
    look();
    const observer = new MutationObserver(look);
    observer.observe(pane, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [selectedReportId]);

  const register = useCallback((builder: CsvBuilder | null) => {
    setCsvBuilder(() => builder);
  }, []);

  const grouped = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const matches = reports.filter((report) => {
      if (!needle) return true;
      const title = t(report.titleKey, { defaultValue: report.titleDefault }).toLowerCase();
      const description = t(report.descriptionKey, { defaultValue: report.descriptionDefault }).toLowerCase();
      const category = t(CATEGORY_LABELS[report.category].key, {
        defaultValue: CATEGORY_LABELS[report.category].defaultValue,
      }).toLowerCase();
      return title.includes(needle) || description.includes(needle) || category.includes(needle);
    });
    return CATEGORY_ORDER.map((category) => ({
      category,
      entries: matches.filter((report) => report.category === category),
    })).filter((group) => group.entries.length > 0);
  }, [reports, search, t]);

  const Module = selected ? reportModuleFor(selected.id) : undefined;
  const subtitle = useMemo(() => {
    if (!selected) return '';
    if (selected.rangeMode === 'monthly') return formatMonth(month);
    // A report whose window is not the reader's to choose says which window it is, so the place every
    // other report keeps its range control does not read as a missing one.
    if (selected.rangeMode === 'none') {
      return selected.fixedWindowKey
        ? t(selected.fixedWindowKey, { defaultValue: selected.fixedWindowDefault ?? '' })
        : '';
    }
    return rangeSubtitle(
      loadedWindow ?? (typeof range === 'number' ? { rangeDays: range, range: null } : { rangeDays: 0, range }),
      t,
      formatDay,
    );
  }, [selected, month, formatMonth, loadedWindow, range, t, formatDay]);

  return (
    <div className="min-h-screen bg-[rgb(var(--color-border-50))] p-6">
      <div className="mx-auto max-w-[1600px] space-y-4">
        <div>
          <h1 className="text-2xl font-semibold text-[rgb(var(--color-text-900))]">
            {t('page.title', { defaultValue: 'Reports' })}
          </h1>
          <p className="mt-1 text-sm text-[rgb(var(--color-text-500))]">
            {t('reportsPage.description', {
              defaultValue: 'Every report in the workspace, in one place. Each one has its own link you can bookmark or share.',
            })}
          </p>
        </div>

        <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
          <Card className="h-fit lg:sticky lg:top-4">
            <CardHeader className="pb-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-[rgb(var(--color-text-400))]" />
                <Input
                  id="reports-search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={t('reportsPage.search.placeholder', { defaultValue: 'Search reports' })}
                  className="pl-8"
                />
              </div>
            </CardHeader>
            <CardContent className="space-y-4 pb-4">
              {grouped.length === 0 ? (
                <p className="text-sm text-[rgb(var(--color-text-500))]">
                  {t('reportsPage.search.noMatches', { defaultValue: 'No reports match that search.' })}
                </p>
              ) : (
                grouped.map((group) => (
                  <div key={group.category}>
                    <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-500))]">
                      {t(CATEGORY_LABELS[group.category].key, {
                        defaultValue: CATEGORY_LABELS[group.category].defaultValue,
                      })}
                    </p>
                    <ul className="space-y-0.5">
                      {group.entries.map((report) => {
                        const Icon = ICONS[report.icon];
                        const isSelected = selected?.id === report.id;
                        // A link, not a button: every report is a real URL, so middle-click and
                        // "open in new window" work without the hub doing anything special.
                        return (
                          <li key={report.id}>
                            <Link
                              id={`reports-select-${report.id}`}
                              href={hrefFor(report.id)}
                              className={`flex items-center gap-2 rounded-md px-2 py-2 text-sm ${
                                isSelected
                                  // A neutral alpha tint under the resting ink rung: the primary ramp
                                  // inverts between theme-modes, so a primary ink on a primary fill
                                  // cannot stay legible in all of them.
                                  ? 'bg-[rgb(var(--color-primary-500)/0.12)] font-medium text-[rgb(var(--color-text-900))]'
                                  : 'text-[rgb(var(--color-text-700))] hover:bg-[rgb(var(--color-border-100))]'
                              }`}
                            >
                              <Icon className="h-4 w-4 shrink-0" />
                              <span className="truncate">
                                {t(report.titleKey, { defaultValue: report.titleDefault })}
                              </span>
                            </Link>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <CardTitle>
                    {selected
                      ? t(selected.titleKey, { defaultValue: selected.titleDefault })
                      : t('reportsPage.fallbackTitle', { defaultValue: 'Report' })}
                  </CardTitle>
                  {subtitle ? (
                    <p className="mt-1 text-sm text-[rgb(var(--color-text-500))]">{subtitle}</p>
                  ) : null}
                  {/* The report is right here; this is the screen around it — the Opportunities
                      drill-through, Ghost Usage's AI triage lane — still one click away. */}
                  {selected?.href ? (
                    <Link
                      id={`reports-owning-screen-${selected.id}`}
                      href={selected.href}
                      className="mt-1 inline-flex items-center gap-1 text-xs text-[rgb(var(--color-text-500))] underline-offset-2 hover:underline"
                    >
                      {t('reportsPage.actions.openOwningScreen', { defaultValue: 'Open on its own screen' })}
                      <ExternalLink className="h-3 w-3" />
                    </Link>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {rangeMode === 'days' ? (
                    <>
                      {[7, 30, 90].map((days) => (
                        <Button
                          key={days}
                          id={`reports-range-${days}`}
                          variant={typeof range === 'number' && rangeDays === days ? 'default' : 'outline'}
                          size="sm"
                          // A preset is the way back out of a custom span.
                          onClick={() => {
                            setRangeDays(days as ReportRangeDays);
                            setCustomRange({ from: undefined, to: undefined });
                          }}
                        >
                          {days}d
                        </Button>
                      ))}
                      <DateRangePicker
                        id="reports-custom-range"
                        value={customRange}
                        onChange={setCustomRange}
                        containerClassName=""
                        datePickerClassName="min-w-[150px]"
                        fromPlaceholder={t('reportsPage.dateRange.customFrom', { defaultValue: 'From date' })}
                        toPlaceholder={t('reportsPage.dateRange.customTo', { defaultValue: 'To date' })}
                        constrainOrder
                        maxDate={today}
                      />
                    </>
                  ) : null}
                  {rangeMode === 'monthly' ? (
                    // The app's own select, not `<input type="month">`: one calendar widget family
                    // across the hub, and a month that cannot be emptied out from under the report.
                    <MonthSelect
                      id="reports-month"
                      value={month}
                      onChange={setMonth}
                      className="w-[170px]"
                      label={t('reportsPage.dateRange.month', { defaultValue: 'Month' })}
                    />
                  ) : null}
                  {/* Offered only when the pane holds a print region to print (see the effect above). */}
                  <PrintButton id="reports-print" size="sm" variant="outline" disabled={!canPrint} />
                  <CsvExportButton id="reports-export-csv" size="sm" variant="outline" getCsv={csvBuilder} />
                  {canSchedule ? (
                    <Button id={`reports-schedule-${selected.id}`} size="sm" variant="outline"
                      onClick={() => setSchedulingReportId(selected.id)}>
                      {t('reportsPage.actions.scheduleReport', { defaultValue: 'Schedule' })}
                    </Button>
                  ) : null}
                  {/* The pop-out the ticket asked for: this report on its own, in a new window, on the
                      window being read — not back at the default. */}
                  <Button id="reports-popout" asChild size="sm" variant="outline">
                    <a
                      href={hrefFor(selected?.id ?? '')}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={t('reportsPage.actions.popOut', { defaultValue: 'Open in a new window' })}
                    >
                      <ExternalLink className="h-4 w-4" />
                    </a>
                  </Button>
                </div>
              </div>
              {customProblem ? (
                <p id="reports-custom-range-error" role="alert" className="mt-2 text-xs text-[rgb(var(--color-destructive))]">
                  {t(customProblem.key, { defaultValue: customProblem.template, ...customProblem.params })}
                </p>
              ) : null}
            </CardHeader>
            <CardContent ref={paneRef}>
              {!selected ? null : Module ? (
                <ReportCsvProvider register={register}>
                  <Suspense fallback={<LoadingReport />}>
                    <Module
                      key={`${selected.id}:${serializeReportLinkContext(initialContext) ?? ''}`}
                      selectedClientId={clientId}
                      onClientChange={setClientId}
                      context={context}
                      onContextChange={setContext}
                      range={selected.rangeMode === 'days' ? range : undefined}
                      month={selected.rangeMode === 'monthly' ? month : undefined}
                      onWindowLoaded={setLoadedWindow}
                    />
                  </Suspense>
                </ReportCsvProvider>
              ) : (
                // Every catalogued report has a module (pinned by reportModules' coverage test), so this
                // is the chunk-failed path: offer the screen that owns the report rather than a blank pane.
                <div className="space-y-3">
                  <p className="text-sm text-[rgb(var(--color-text-600))]">
                    {t(selected.descriptionKey, { defaultValue: selected.descriptionDefault })}
                  </p>
                  {selected.href ? (
                    <Button id={`reports-open-${selected.id}`} asChild size="sm">
                      <Link href={selected.href}>
                        {t('reportsPage.actions.openReport', { defaultValue: 'Open report' })}
                      </Link>
                    </Button>
                  ) : (
                    <p className="text-sm text-[rgb(var(--color-text-500))]">
                      {t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' })}
                    </p>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
        {scheduleCapabilities?.canRead ? <ScheduledReportsList key={schedulesVersion} /> : null}
        {schedulingReportId && schedulingReportId === selected?.id ? (
          <ScheduleReportDialog
            key={schedulingReportId}
            initialContext={context}
            isOpen
            reportId={schedulingReportId}
            onClose={() => setSchedulingReportId(null)}
            onSaved={() => {
              setSchedulingReportId(null);
              setSchedulesVersion((version) => version + 1);
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
