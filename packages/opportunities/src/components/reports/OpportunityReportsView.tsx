'use client';

import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableDetailHeader } from '@alga-psa/ui/components/PrintableDetailHeader';
import { PrintableSummary } from '@alga-psa/ui/components/PrintableSummary';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { BentoEyebrow, BentoStat, BentoTile, BentoTileSkeleton } from '@alga-psa/ui/components/bento';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import type { HostedReportProps } from '@alga-psa/ui/lib/reportHost';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import type { ColumnDefinition, OpportunityStage } from '@alga-psa/types';
import {
  getOpportunityPipelineReport,
  type IOpportunityPipelineReport,
} from '../../actions/reportActions';
import type { IOpportunityPipelineReportStage } from '../../lib/pipelineReporting';
import { OPPORTUNITY_STAGE_LABELS } from '../../lib/opportunityStages';

/**
 * The one-screen answer to "how much is in the pipeline and what closes soon".
 * Grouped per currency; one-time always means NRR + hardware. Every total
 * opens up: the stage rows behind it are listed, and each row walks through to
 * the deals it counted, so no figure here is a number you have to take on
 * faith.
 */
export function OpportunityReportsView({
  onOpenForecast,
  onOpenStage,
  hostedRange,
}: {
  onOpenForecast?: () => void;
  /** Walks through to the Pipeline tab, filtered to the stage that was clicked. */
  onOpenStage?: (stage: OpportunityStage) => void;
} & HostedReportProps) {
  const { t } = useTranslation('msp/opportunities');
  // Hosted in the reports hub: its header carries this report's Print button, so the one below stands
  // aside rather than offering a second. The pipeline is a snapshot, so there is no window to take.
  const hosted = hostedRange !== undefined;
  const [report, setReport] = useState<IOpportunityPipelineReport | null>(null);
  const [failed, setFailed] = useState(false);
  const [noAccess, setNoAccess] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getOpportunityPipelineReport()
      .then((result) => {
        if (!active) return;
        // The report catalog refuses this report by returning its sentence, so a viewer who may not see the
        // pipeline reads why rather than "temporarily unavailable".
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setNoAccess(getErrorMessage(result));
          return;
        }
        setReport(result);
        setExpanded(result.by_currency[0]?.currency_code ?? null);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, []);

  // Export the per-currency pipeline totals and the stage rows behind them.
  useRegisterReportCsv(
    useMemo(() => (report ? () => buildPipelineCsv(report, t) : null), [report, t]),
  );

  if (noAccess) {
    return (
      <p id="opportunity-pipeline-no-access" className="text-sm text-[rgb(var(--color-text-600))]">
        {noAccess}
      </p>
    );
  }

  if (failed) {
    return (
      <p className="text-sm text-[rgb(var(--color-text-500))]">
        {t('opportunities.reports.unavailable', 'Pipeline totals are temporarily unavailable.')}
      </p>
    );
  }

  if (!report) {
    return (
      <div
        className="grid grid-cols-1 gap-3 sm:grid-cols-4"
        aria-label={t('opportunities.reports.loading', 'Loading pipeline report')}
      >
        {[0, 1, 2, 3].map((item) => (
          <BentoTileSkeleton key={item} id={`opportunity-report-skeleton-${item}`} />
        ))}
      </div>
    );
  }

  if (report.by_currency.length === 0) {
    return (
      <EmptyState
        title={t('opportunities.reports.emptyTitle', 'Nothing to report yet')}
        description={t(
          'opportunities.reports.emptyBody',
          'Open a deal and the pipeline totals show up here.'
        )}
      />
    );
  }

  const stageColumns = (currencyCode: string): ColumnDefinition<IOpportunityPipelineReportStage>[] => {
    const money = (cents: number) => formatCurrencyFromMinorUnits(cents, undefined, currencyCode);
    const perMonth = t('opportunities.perMonthSuffix', '/mo');
    return [
      {
        title: t('opportunities.list.stage', 'Stage'),
        dataIndex: 'stage',
        render: (_value: unknown, stageRow: IOpportunityPipelineReportStage) => {
          const label = OPPORTUNITY_STAGE_LABELS[stageRow.stage];
          return (
            <div className="min-w-0">
              {onOpenStage ? (
                <Button
                  id={`opportunity-report-stage-${currencyCode}-${stageRow.stage}`}
                  variant="link"
                  size="xs"
                  className="h-auto justify-start px-0 py-0 text-sm font-medium"
                  onClick={() => onOpenStage(stageRow.stage)}
                >
                  {t(label.key, label.fallback)}
                </Button>
              ) : (
                <span className="text-sm font-medium">{t(label.key, label.fallback)}</span>
              )}
              <div className="text-[11px] text-[rgb(var(--color-text-400))]">
                {t('opportunities.reports.rate', '{{pct}}% base rate', { pct: Math.round(stageRow.rate * 100) })}
              </div>
            </div>
          );
        },
      },
      {
        title: t('opportunities.reports.deals', 'Deals'),
        dataIndex: 'opportunity_count',
        headerClassName: 'text-right',
        cellClassName: 'text-right',
        render: (_value: unknown, stageRow: IOpportunityPipelineReportStage) => (
          <span className="tabular-nums">{stageRow.opportunity_count}</span>
        ),
      },
      {
        title: t('opportunities.list.mrr', 'Recurring'),
        dataIndex: 'mrr_cents',
        headerClassName: 'text-right',
        cellClassName: 'text-right',
        render: (_value: unknown, stageRow: IOpportunityPipelineReportStage) => (
          <span className="tabular-nums">{money(stageRow.mrr_cents)}{perMonth}</span>
        ),
      },
      {
        title: t('opportunities.list.oneTime', 'One-time'),
        dataIndex: 'one_time_cents',
        headerClassName: 'text-right',
        cellClassName: 'text-right',
        render: (_value: unknown, stageRow: IOpportunityPipelineReportStage) => (
          <span className="tabular-nums">{money(stageRow.one_time_cents)}</span>
        ),
      },
      {
        title: t('opportunities.reports.weighted', 'Weighted forecast'),
        dataIndex: 'weighted_mrr_cents',
        headerClassName: 'text-right',
        cellClassName: 'text-right',
        render: (_value: unknown, stageRow: IOpportunityPipelineReportStage) => (
          <span className="tabular-nums text-[rgb(var(--color-text-500))]">
            {money(stageRow.weighted_mrr_cents)}{perMonth}
          </span>
        ),
      },
    ];
  };

  return (
    <div id="opportunities-reports" className="mx-auto w-full max-w-4xl space-y-6">
      {/* The whole intro row belongs to this screen. Hosted, the hub's header already names the report
          and says which window a snapshot covers, carries the Print button, and the walk-through this
          paragraph describes is reached through "Open on its own screen". */}
      {hosted ? null : (
        <div className="flex flex-wrap items-start justify-between gap-3 print:hidden">
          <p className="max-w-2xl text-[13px] text-[rgb(var(--color-text-500))]">
            {t(
              'opportunities.reports.intro',
              'Open pipeline as it stands today, grouped by the currency each deal is priced in. Open a total to see the stages behind it, then select a stage to review the deals it counted.'
            )}
          </p>
          <PrintButton
            id="opportunity-report-print"
            type="button"
            size="xs"
            variant="outline"
            label={t('opportunities.reports.print', 'Print')}
          />
        </div>
      )}

      {report.by_currency.map((row) => {
        const fmt = (cents: number) => formatCurrencyFromMinorUnits(cents, undefined, row.currency_code);
        const isExpanded = expanded === row.currency_code;
        return (
          <section key={row.currency_code} className="space-y-3">
            <BentoEyebrow id={`opportunity-report-currency-${row.currency_code}`}>{row.currency_code}</BentoEyebrow>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Tile
                id={`opportunity-report-open-${row.currency_code}`}
                label={t('opportunities.reports.openPipeline', 'Open pipeline')}
                primary={`${fmt(row.open_mrr_cents)}${t('opportunities.perMonthSuffix', '/mo')}`}
                secondary={t('opportunities.reports.plusOneTime', '+ {{amount}} one-time', {
                  amount: fmt(row.open_one_time_cents),
                })}
                note={t('opportunities.reports.openCount', '{{n}} open', { n: row.open_count })}
              />
              <Tile
                id={`opportunity-report-weighted-${row.currency_code}`}
                label={t('opportunities.reports.weighted', 'Weighted forecast')}
                primary={`${fmt(row.weighted_mrr_cents)}${t('opportunities.perMonthSuffix', '/mo')}`}
                secondary={t('opportunities.reports.plusOneTime', '+ {{amount}} one-time', {
                  amount: fmt(row.weighted_one_time_cents),
                })}
                note={t('opportunities.reports.weightedNote', 'Stage base rates')}
              />
              <Tile
                id={`opportunity-report-closing-${row.currency_code}`}
                label={t('opportunities.reports.closing30', 'Closing in 30 days')}
                primary={`${fmt(row.closing_30d_mrr_cents)}${t('opportunities.perMonthSuffix', '/mo')}`}
                secondary={t('opportunities.reports.plusOneTime', '+ {{amount}} one-time', {
                  amount: fmt(row.closing_30d_one_time_cents),
                })}
                note={t('opportunities.reports.openCount', '{{n}} open', { n: row.closing_30d_count })}
              />
              <Tile
                id={`opportunity-report-won-${row.currency_code}`}
                label={t('opportunities.reports.newMrrQuarter', 'New MRR this quarter')}
                primary={`${fmt(row.won_quarter_mrr_cents)}${t('opportunities.perMonthSuffix', '/mo')}`}
                secondary={t('opportunities.reports.plusOneTime', '+ {{amount}} one-time', {
                  amount: fmt(row.won_quarter_one_time_cents),
                })}
                note={t('opportunities.reports.wonCount', '{{n}} won · {{quarter}}', {
                  n: row.won_quarter_count,
                  quarter: report.quarter_label,
                })}
                onOpen={onOpenStage ? () => onOpenStage('won') : undefined}
              />
            </div>

            <Button
              id={`opportunity-report-breakdown-toggle-${row.currency_code}`}
              size="xs"
              variant="ghost"
              className="print:hidden"
              onClick={() => setExpanded(isExpanded ? null : row.currency_code)}
            >
              {isExpanded ? (
                <ChevronDown className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronRight className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              )}
              {t('opportunities.reports.byStage', 'By stage')}
            </Button>

            {isExpanded ? (
              <div id={`opportunity-report-breakdown-${row.currency_code}`}>
                <DataTable
                  id={`opportunity-report-breakdown-table-${row.currency_code}`}
                  data={row.by_stage}
                  columns={stageColumns(row.currency_code)}
                  pagination={false}
                />
              </div>
            ) : null}
          </section>
        );
      })}
      {onOpenForecast ? (
        <Button
          id="opportunity-report-open-forecast"
          variant="link"
          size="sm"
          className="px-0 print:hidden"
          onClick={onOpenForecast}
        >
          {t('opportunities.reports.openForecast', 'Open the calibrated forecast')}
          <ArrowRight className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      ) : null}

      <PipelineReportPrintout report={report} />
    </div>
  );
}

/**
 * The print copy of the report: one page region the shared print hook targets,
 * so the printout is the report itself rather than a screenshot of the browser
 * window. Every currency prints its own totals and stage table.
 */
function PipelineReportPrintout({ report }: { report: IOpportunityPipelineReport }) {
  const { t } = useTranslation('msp/opportunities');
  const perMonth = t('opportunities.perMonthSuffix', '/mo');

  return (
    <div className="app-print-root app-print-only" id="opportunities-report-print">
      <PrintableDetailHeader
        title={t('opportunities.reports.printTitle', 'Pipeline report')}
        subtitle={t('opportunities.reports.printSubtitle', 'As of {{date}}', {
          date: new Date().toLocaleDateString(),
        })}
        fields={[
          {
            label: t('opportunities.reports.printCurrencies', 'Currencies'),
            value: report.by_currency.map((row) => row.currency_code).join(', '),
          },
          { label: t('opportunities.reports.printQuarter', 'Quarter'), value: report.quarter_label },
        ]}
      />
      {report.by_currency.map((row) => {
        const fmt = (cents: number) => formatCurrencyFromMinorUnits(cents, undefined, row.currency_code);
        const columns: PrintableTableColumn<(typeof row)['by_stage'][number]>[] = [
          {
            key: 'stage',
            header: t('opportunities.list.stage', 'Stage'),
            render: (stageRow) => {
              const label = OPPORTUNITY_STAGE_LABELS[stageRow.stage];
              return t(label.key, label.fallback);
            },
          },
          {
            key: 'count',
            header: t('opportunities.reports.deals', 'Deals'),
            render: (stageRow) => String(stageRow.opportunity_count),
          },
          {
            key: 'mrr',
            header: t('opportunities.list.mrr', 'Recurring'),
            render: (stageRow) => `${fmt(stageRow.mrr_cents)}${perMonth}`,
          },
          {
            key: 'one_time',
            header: t('opportunities.list.oneTime', 'One-time'),
            render: (stageRow) => fmt(stageRow.one_time_cents),
          },
          {
            key: 'weighted',
            header: t('opportunities.reports.weighted', 'Weighted forecast'),
            render: (stageRow) => `${fmt(stageRow.weighted_mrr_cents)}${perMonth}`,
          },
        ];
        return (
          <section key={row.currency_code}>
            <header className="app-print-table-header">
              <h2>
                {t('opportunities.reports.printCurrencySection', '{{currency}} pipeline', {
                  currency: row.currency_code,
                })}
              </h2>
            </header>
            <PrintableSummary
              metrics={[
                {
                  label: t('opportunities.reports.openPipeline', 'Open pipeline'),
                  value: `${fmt(row.open_mrr_cents)}${perMonth}`,
                },
                {
                  label: t('opportunities.list.oneTime', 'One-time'),
                  value: fmt(row.open_one_time_cents),
                },
                {
                  label: t('opportunities.reports.weighted', 'Weighted forecast'),
                  value: `${fmt(row.weighted_mrr_cents)}${perMonth}`,
                },
                {
                  label: t('opportunities.reports.closing30', 'Closing in 30 days'),
                  value: `${fmt(row.closing_30d_mrr_cents)}${perMonth}`,
                },
                {
                  label: t('opportunities.reports.newMrrQuarter', 'New MRR this quarter'),
                  value: `${fmt(row.won_quarter_mrr_cents)}${perMonth}`,
                },
              ]}
            />
            <PrintableTable
              title={t('opportunities.reports.byStage', 'By stage')}
              rows={row.by_stage}
              columns={columns}
              getRowKey={(stageRow) => `${row.currency_code}-${stageRow.stage}`}
              emptyMessage={t('opportunities.reports.emptyTitle', 'Nothing to report yet')}
            />
          </section>
        );
      })}
    </div>
  );
}

function Tile({
  id,
  label,
  primary,
  secondary,
  note,
  onOpen,
}: {
  id: string;
  label: string;
  primary: string;
  secondary: string;
  note: string;
  onOpen?: () => void;
}) {
  const { t } = useTranslation('msp/opportunities');
  return (
    <BentoTile
      id={id}
      title={label}
      action={
        onOpen ? (
          // Icon-only: a text button here squeezes the tile's own title to an ellipsis.
          <Button
            id={`${id}-open`}
            size="xs"
            variant="ghost"
            className="px-1 print:hidden"
            aria-label={t('opportunities.reports.view', 'View')}
            title={t('opportunities.reports.view', 'View')}
            onClick={onOpen}
          >
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        ) : undefined
      }
    >
      <BentoStat id={`${id}-stat`} value={<span className="tabular-nums">{primary}</span>} label={secondary} />
      <p className="mt-1 text-[11px] text-[rgb(var(--color-text-400))]">{note}</p>
    </BentoTile>
  );
}


function stageLabel(
  stage: OpportunityStage,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const label = OPPORTUNITY_STAGE_LABELS[stage];
  return label ? t(label.key, { defaultValue: label.fallback }) : String(stage);
}

/** Per-currency pipeline totals plus the stage breakdown behind each, money in major units. */
export function buildPipelineCsv(
  report: IOpportunityPipelineReport,
  t: (key: string, options?: Record<string, unknown>) => string,
): CsvDocument {
  return {
    filename: csvFilename(['opportunity-pipeline', report.quarter_label]),
    sections: [
      {
        title: t('reports.title', { defaultValue: 'Pipeline' }),
        headers: [
          t('reports.csv.currency', { defaultValue: 'Currency' }),
          t('reports.csv.openCount', { defaultValue: 'Open deals' }),
          t('reports.csv.openMrr', { defaultValue: 'Open MRR' }),
          t('reports.csv.openOneTime', { defaultValue: 'Open one-time' }),
          t('reports.csv.weightedMrr', { defaultValue: 'Weighted MRR' }),
          t('reports.csv.weightedOneTime', { defaultValue: 'Weighted one-time' }),
          t('reports.csv.closing30dCount', { defaultValue: 'Closing in 30 days' }),
          t('reports.csv.wonQuarterCount', { defaultValue: 'Won this quarter' }),
          t('reports.csv.wonQuarterMrr', { defaultValue: 'Won MRR this quarter' }),
        ],
        rows: report.by_currency.map((currency) => [
          currency.currency_code,
          currency.open_count,
          currency.open_mrr_cents / 100,
          currency.open_one_time_cents / 100,
          currency.weighted_mrr_cents / 100,
          currency.weighted_one_time_cents / 100,
          currency.closing_30d_count,
          currency.won_quarter_count,
          currency.won_quarter_mrr_cents / 100,
        ]),
      },
      {
        title: t('reports.csv.byStage', { defaultValue: 'By stage' }),
        headers: [
          t('reports.csv.currency', { defaultValue: 'Currency' }),
          t('reports.csv.stage', { defaultValue: 'Stage' }),
          t('reports.csv.openCount', { defaultValue: 'Open deals' }),
          t('reports.csv.openMrr', { defaultValue: 'Open MRR' }),
          t('reports.csv.openOneTime', { defaultValue: 'Open one-time' }),
        ],
        rows: report.by_currency.flatMap((currency) =>
          currency.by_stage.map((stage) => [
            currency.currency_code,
            // Stage labels are translated, so the file reads the way the screen does.
            stageLabel(stage.stage, t),
            stage.opportunity_count,
            stage.mrr_cents / 100,
            stage.one_time_cents / 100,
          ]),
        ),
      },
    ],
  };
}
