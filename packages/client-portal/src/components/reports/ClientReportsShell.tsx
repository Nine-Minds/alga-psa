'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Card } from '@alga-psa/ui/components/Card';
import { CsvExportButton } from '@alga-psa/ui/components/CsvExportButton';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { ReportCsvProvider, type CsvBuilder } from '@alga-psa/ui/lib/reportCsv';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useSetClientPortalHeader } from '../layout/ClientPortalPageContext';
import {
  clientPortalReport,
  grantedClientPortalReports,
  type ClientPortalReportAccess,
  type ClientPortalReportKey,
} from './clientPortalReports';

interface ReportRecord {
  title: string;
  subtitle?: string;
}

const ReportRecordContext = createContext<((record: ReportRecord | null) => void) | null>(null);

/** Names the page after the one record a report shows, once it has loaded. */
export function useReportRecord(title: string | null, subtitle?: string) {
  const setRecord = useContext(ReportRecordContext);
  useEffect(() => {
    if (!setRecord || !title) return;
    setRecord({ title, subtitle });
    return () => setRecord(null);
  }, [setRecord, title, subtitle]);
}

export interface ClientReportsShellProps extends ClientPortalReportAccess {
  /** Which report is open; its entry titles the pane and marks the list. */
  selectedKey: ClientPortalReportKey;
  /** Overrides the pane title, for a screen inside a report (one audit of the audit report). */
  title?: string;
  /** Replaces the entry's description under the title: the day or window the figures cover. */
  subtitle?: string;
  /** The back control of a screen inside a report, such as one audit of the audit report. */
  back?: ReactNode;
  /** Rendered at the right of the header, before Print and Export: a filter. */
  actions?: ReactNode;
  children: ReactNode;
  id?: string;
}

/**
 * The frame every portal report is read in: the reports this viewer holds down the side, the open
 * one beside them.
 *
 * Deliberately the MSP reports hub's layout (`ReportsHub`), down to the Print and Export CSV
 * buttons in the pane header and the registration hook the report hands its CSV builder to — a
 * provider walking a client through a report should not be learning a second screen. The portal's
 * list is short and needs no search box. There is no shared window to pick: each report says which
 * day it was measured on in its own subtitle, or offers its own period.
 */
export function ClientReportsShell({
  selectedKey,
  title,
  subtitle,
  back,
  actions,
  children,
  id = 'client-reports',
  ...access
}: ClientReportsShellProps) {
  const { t } = useTranslation('client-portal');
  // The builder lives in a ref and only its presence is state: a report that hands over a fresh
  // closure on every render (the easy mistake — the memo is the report's to remember) would
  // otherwise re-render the shell, re-render the report, register again, and spin the tab.
  const csvBuilder = useRef<CsvBuilder | null>(null);
  const [hasCsv, setHasCsv] = useState(false);
  const [canPrint, setCanPrint] = useState(false);
  const [record, setRecord] = useState<ReportRecord | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);

  useSetClientPortalHeader({ title: t('nav.reports', { defaultValue: 'Reports' }) });

  const entries = grantedClientPortalReports(access);
  const selected = clientPortalReport(selectedKey);

  // A fresh report has loaded nothing yet, so there is nothing to export.
  useEffect(() => {
    csvBuilder.current = null;
    setHasCsv(false);
  }, [selectedKey]);

  // Print is offered once the open report has rendered a print region: the print stylesheet keeps
  // nothing outside one, so Print over a report still loading would hand the reader a blank sheet.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const look = () => setCanPrint(!!pane.querySelector('.app-print-root, [data-print-region]'));
    look();
    const observer = new MutationObserver(look);
    observer.observe(pane, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [selectedKey]);

  const register = useCallback((builder: CsvBuilder | null) => {
    csvBuilder.current = builder;
    setHasCsv(!!builder);
  }, []);

  /**
   * `null` until a report has loaded a payload, which is what keeps the export honest: a builder
   * only exists after the server agreed to answer, so the button has no path to data the viewer
   * was refused.
   */
  const getCsv = useMemo(() => (hasCsv ? () => csvBuilder.current!() : null), [hasCsv]);

  return (
    <ListPage edge="shell" id={id}>
      <ListPageHeading
        back={back}
        title={record?.title ?? title ?? t(selected.titleKey, { defaultValue: selected.titleDefault })}
        subtitle={record?.subtitle ?? subtitle ?? t(selected.descriptionKey, { defaultValue: selected.descriptionDefault })}
        actions={
          <>
            {actions}
            <PrintButton id={`${id}-print-button`} variant="outline" disabled={!canPrint} />
            <CsvExportButton
              id={`${id}-export-button`}
              variant="outline"
              getCsv={getCsv}
              label={t('reports.actions.exportCsv', { defaultValue: 'Export CSV' })}
            />
          </>
        }
      />
      <div className="grid gap-block lg:grid-cols-[240px_minmax(0,1fr)]">
        <Card className="self-start lg:sticky lg:top-0">
          <div className="p-tile">
            <ul className="space-y-title">
              {entries.map((entry) => {
                const Icon = entry.icon;
                const isSelected = entry.key === selectedKey;
                // A link, not a button: every report is a real URL the reader can bookmark or send on.
                return (
                  <li key={entry.key}>
                    <Link
                      prefetch={false}
                      id={`${id}-select-${entry.key}`}
                      href={entry.href}
                      aria-current={isSelected ? 'page' : undefined}
                      className={`flex items-center gap-toolbar rounded-md px-inset-x py-list-row text-sm ${
                        isSelected
                          ? 'bg-[rgb(var(--color-primary-500)/0.12)] font-medium text-[rgb(var(--color-text-900))]'
                          : 'text-[rgb(var(--color-text-700))] hover:bg-[rgb(var(--color-border-100))]'
                      }`}
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      <span className="truncate">{t(entry.titleKey, { defaultValue: entry.titleDefault })}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        </Card>

        <Card>
          <div className="p-card" ref={paneRef}>
            <ReportRecordContext.Provider value={setRecord}>
              <ReportCsvProvider register={register}>{children}</ReportCsvProvider>
            </ReportRecordContext.Provider>
          </div>
        </Card>
      </div>
    </ListPage>
  );
}

export default ClientReportsShell;
