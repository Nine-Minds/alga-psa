'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { AlertCircle, ArrowLeft, ChevronDown, ChevronRight, Info, RefreshCw, Settings } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { Label } from '@alga-psa/ui/components/Label';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableDetailHeader } from '@alga-psa/ui/components/PrintableDetailHeader';
import { PrintableSummary } from '@alga-psa/ui/components/PrintableSummary';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import { isReportAccessRefusal } from '@alga-psa/reporting/catalog/reportRefusal';
import type { ColumnDefinition } from '@alga-psa/types';
import { getAgreementProfitability, getClientProfitability, getProfitabilitySummary, getTicketProfitability } from '@alga-psa/billing/actions/profitabilityReportActions';
import type { AgreementProfitabilityRow, ClientProfitabilityRow, ContractLineProfitabilityRow, ProfitabilityMetricFields, ProfitabilitySummary, TicketProfitabilityRow } from '@alga-psa/billing/actions/profitabilityReportActions';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { HostedReportProps } from '@alga-psa/ui/lib/reportHost';

type DateRange = {
  startDate: string;
  endDate: string;
};

export function getLastCompleteMonthRange(today = new Date()): DateRange {
  const firstOfCurrentMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const lastOfPreviousMonth = new Date(firstOfCurrentMonth);
  lastOfPreviousMonth.setUTCDate(0);
  const firstOfPreviousMonth = new Date(Date.UTC(
    lastOfPreviousMonth.getUTCFullYear(),
    lastOfPreviousMonth.getUTCMonth(),
    1
  ));

  return {
    startDate: firstOfPreviousMonth.toISOString().slice(0, 10),
    endDate: lastOfPreviousMonth.toISOString().slice(0, 10),
  };
}

function idPart(value: string | null | undefined): string {
  return (value || 'none').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
}

function ratioBadgeVariant(value: number | null): 'success' | 'warning' | 'error' | 'secondary' {
  if (value === null) return 'secondary';
  if (value < 0) return 'error';
  if (value < 20) return 'warning';
  return 'success';
}

function hasWarnings(fields: ProfitabilityMetricFields): boolean {
  return fields.uncostedMinutes > 0
    || fields.unattributedMinutes > 0
    || fields.unapprovedMinutes > 0
    || fields.zeroDurationEntryCount > 0
    || fields.uncostedMaterialCount > 0
    || fields.unconvertedRevenueCount > 0
    || fields.materialCurrencyMismatchCount > 0;
}

function warningItems(fields: ProfitabilityMetricFields, t: ReturnType<typeof useTranslation>['t']): string[] {
  return [
    fields.uncostedMinutes > 0 && t('contractReports.profitability.warnings.uncostedMinutes', {
      defaultValue: '{{hours}} uncosted hours',
      hours: (fields.uncostedMinutes / 60).toFixed(1),
    }),
    fields.unattributedMinutes > 0 && t('contractReports.profitability.warnings.unattributedMinutes', {
      defaultValue: '{{hours}} unattributed hours',
      hours: (fields.unattributedMinutes / 60).toFixed(1),
    }),
    fields.unapprovedMinutes > 0 && t('contractReports.profitability.warnings.unapprovedMinutes', {
      defaultValue: '{{hours}} unapproved hours included',
      hours: (fields.unapprovedMinutes / 60).toFixed(1),
    }),
    fields.zeroDurationEntryCount > 0 && t('contractReports.profitability.warnings.zeroDuration', {
      defaultValue: '{{count}} zero-duration entries',
      count: fields.zeroDurationEntryCount,
    }),
    fields.uncostedMaterialCount > 0 && t('contractReports.profitability.warnings.uncostedMaterials', {
      defaultValue: '{{count}} uncosted materials',
      count: fields.uncostedMaterialCount,
    }),
    fields.unconvertedRevenueCount > 0 && t('contractReports.profitability.warnings.unconvertedRevenue', {
      defaultValue: '{{count}} unconverted revenue rows',
      count: fields.unconvertedRevenueCount,
    }),
    fields.materialCurrencyMismatchCount > 0 && t('contractReports.profitability.warnings.materialCurrencyMismatch', {
      defaultValue: '{{count}} material currency mismatches',
      count: fields.materialCurrencyMismatchCount,
    }),
  ].filter(Boolean) as string[];
}

function rowName(row: AgreementProfitabilityRow): string {
  return row.contractName;
}

type Translator = ReturnType<typeof useTranslation>['t'];

function ticketLabel(row: TicketProfitabilityRow, t: Translator): string {
  const title = row.title || t('contractReports.profitability.fallbacks.untitledTicket', { defaultValue: 'Untitled ticket' });
  return row.ticketNumber
    ? t('contractReports.profitability.formats.ticketWithNumber', {
      defaultValue: '#{{number}} {{title}}',
      number: row.ticketNumber,
      title,
    })
    : title;
}

function attributionLabel(value: TicketProfitabilityRow['attribution'], t: Translator): string {
  if (value === 'exact') return t('contractReports.profitability.attribution.exact', { defaultValue: 'Exact' });
  if (value === 'allocated') return t('contractReports.profitability.attribution.allocated', { defaultValue: 'Allocated' });
  return t('contractReports.profitability.attribution.none', { defaultValue: 'None' });
}

const ProfitabilityReport: React.FC<HostedReportProps> = ({ hostedRange }) => {
  const { t } = useTranslation('msp/reports');
  const { formatCurrency, formatDate } = useFormatters();
  const defaultRange = useMemo(() => getLastCompleteMonthRange(), []);
  // Hosted in the reports hub the window is the hub's, so the Start/End/Apply form steps aside: one
  // range control on screen, and it is the one the URL carries.
  const hosted = hostedRange !== undefined;
  const [ownRange, setOwnRange] = useState<DateRange>(defaultRange);
  const [draftRange, setDraftRange] = useState<DateRange>(defaultRange);
  const dateRange = useMemo<DateRange>(
    () => (hostedRange ? { startDate: hostedRange.from, endDate: hostedRange.to } : ownRange),
    [hostedRange?.from, hostedRange?.to, ownRange],
  );
  const [summary, setSummary] = useState<ProfitabilitySummary | null>(null);
  const [clients, setClients] = useState<ClientProfitabilityRow[]>([]);
  const [agreements, setAgreements] = useState<AgreementProfitabilityRow[]>([]);
  const [tickets, setTickets] = useState<TicketProfitabilityRow[]>([]);
  const [selectedClient, setSelectedClient] = useState<ClientProfitabilityRow | null>(null);
  const [selectedAgreement, setSelectedAgreement] = useState<AgreementProfitabilityRow | null>(null);
  const [expandedAgreements, setExpandedAgreements] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [noAccess, setNoAccess] = useState<string | null>(null);

  const currencyCode = summary?.currencyCode ?? 'USD';
  // Export the three profitability tables for the range on screen.
  useRegisterReportCsv(
    useMemo(
      () => (summary ? () => buildProfitabilityCsv({ summary, clients, agreements, tickets }, dateRange, t) : null),
      [summary, clients, agreements, tickets, dateRange, t],
    ),
  );

  const formatCents = (cents: number): string => formatCurrency(cents / 100, currencyCode);
  const formatPercent = (value: number | null): string => (
    value === null
      ? t('units.dash', { defaultValue: '-' })
      : t('contractReports.profitability.formats.percent', { defaultValue: '{{value}}%', value: value.toFixed(1) })
  );
  const formatHours = (minutes: number): string => t('contractReports.profitability.formats.hours', {
    defaultValue: '{{value}} hrs',
    value: (minutes / 60).toFixed(1),
  });
  const formatRate = (cents: number | null): string => (
    cents === null
      ? t('units.dash', { defaultValue: '-' })
      : t('contractReports.profitability.formats.hourlyRate', {
        defaultValue: '{{value}}/hr',
        value: formatCents(cents),
      })
  );

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        setLoading(true);
        setError(null);
        const [summaryData, clientRows, agreementRows, ticketRows] = await Promise.all([
          getProfitabilitySummary(dateRange),
          getClientProfitability(dateRange),
          getAgreementProfitability({
            ...dateRange,
            clientId: selectedClient?.clientId ?? undefined,
          }),
          getTicketProfitability({
            ...dateRange,
            clientId: selectedClient?.clientId ?? undefined,
            clientContractId: selectedAgreement?.clientContractId ?? undefined,
          }),
        ]);

        if (cancelled) return;
        const returnedError = [summaryData, clientRows, agreementRows, ticketRows].find(
          (result) => isActionMessageError(result) || isActionPermissionError(result)
        );
        if (returnedError) {
          // A refusal from the report catalog — a plan floor, a permission, or the client scope this
          // report cannot be narrowed to — is a boundary, not a fault, so it reads as the catalogued
          // sentence rather than under a destructive "Error Loading Profitability" banner. Anything
          // else is a real failure and keeps the alert.
          if (isReportAccessRefusal(returnedError)) {
            setNoAccess(getErrorMessage(returnedError));
          } else {
            setError(getErrorMessage(returnedError));
          }
          return;
        }
        setNoAccess(null);
        setSummary(summaryData);
        setClients(clientRows);
        setAgreements(agreementRows);
        setTickets(ticketRows);
      } catch (err) {
        if (cancelled) return;
        console.error('Failed to load profitability data:', err);
        setError(t('contractReports.profitability.errors.load', {
          defaultValue: 'Failed to load profitability data',
        }));
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    load();

    return () => {
      cancelled = true;
    };
  }, [dateRange, selectedClient, selectedAgreement, t]);

  useEffect(() => {
    setSelectedAgreement(null);
    setExpandedAgreements(new Set());
  }, [selectedClient]);

  const metricColumns = <T extends ProfitabilityMetricFields>(nameColumn: ColumnDefinition<T>): ColumnDefinition<T>[] => [
    nameColumn,
    {
      title: t('contractReports.profitability.table.revenue', { defaultValue: 'Revenue' }),
      dataIndex: 'revenue',
      render: (value: number) => formatCents(value),
    },
    {
      title: t('contractReports.profitability.table.laborCost', { defaultValue: 'Labor Cost' }),
      dataIndex: 'laborCost',
      render: (value: number) => formatCents(value),
    },
    {
      title: t('contractReports.profitability.table.materialCost', { defaultValue: 'Material Cost' }),
      dataIndex: 'materialCost',
      render: (value: number) => formatCents(value),
    },
    {
      title: t('contractReports.profitability.table.margin', { defaultValue: 'Margin' }),
      dataIndex: 'margin',
      render: (value: number) => formatCents(value),
    },
    {
      title: t('contractReports.profitability.table.marginPct', { defaultValue: 'Margin %' }),
      dataIndex: 'marginPct',
      render: (value: number | null) => (
        <Badge variant={ratioBadgeVariant(value)}>{formatPercent(value)}</Badge>
      ),
    },
    {
      title: t('contractReports.profitability.table.hours', { defaultValue: 'Hours' }),
      dataIndex: 'totalMinutes',
      render: (value: number) => formatHours(value),
    },
    {
      title: t('contractReports.profitability.table.ehr', { defaultValue: 'EHR' }),
      dataIndex: 'effectiveHourlyRate',
      render: (value: number | null) => formatRate(value),
    },
  ];

  const clientColumns: ColumnDefinition<ClientProfitabilityRow>[] = metricColumns<ClientProfitabilityRow>({
    title: t('contractReports.profitability.table.client', { defaultValue: 'Client' }),
    dataIndex: 'clientName',
    render: (value: string, record: ClientProfitabilityRow) => (
      <div className="flex items-center gap-2">
        <span className="font-medium">{value}</span>
        {hasWarnings(record) && (
          <span
            className="inline-flex"
            title={warningItems(record, t).join(t('contractReports.profitability.formats.listSeparator', { defaultValue: ', ' }))}
          >
            <AlertCircle className="h-4 w-4 text-amber-600" aria-hidden="true" />
          </span>
        )}
      </div>
    ),
  });

  const agreementColumns: ColumnDefinition<AgreementProfitabilityRow>[] = metricColumns<AgreementProfitabilityRow>({
    title: t('contractReports.profitability.table.agreement', { defaultValue: 'Agreement' }),
    dataIndex: 'contractName',
    render: (_value: string, record: AgreementProfitabilityRow) => (
      <div className="flex items-center gap-2">
        <Button
          id={`profitability-toggle-lines-${idPart(record.clientContractId ?? record.rowType)}`}
          type="button"
          variant="ghost"
          size="sm"
          onClick={(event) => {
            event.stopPropagation();
            const key = record.clientContractId ?? record.rowType;
            setExpandedAgreements((current) => {
              const next = new Set(current);
              if (next.has(key)) {
                next.delete(key);
              } else {
                next.add(key);
              }
              return next;
            });
          }}
        >
          {expandedAgreements.has(record.clientContractId ?? record.rowType)
            ? <ChevronDown className="h-4 w-4" aria-hidden="true" />
            : <ChevronRight className="h-4 w-4" aria-hidden="true" />}
          <span className="sr-only">{t('contractReports.profitability.actions.toggleLines', { defaultValue: 'Toggle lines' })}</span>
        </Button>
        <span className="font-medium">{rowName(record)}</span>
        {record.rowType !== 'agreement' && (
          <Badge variant="secondary">
            {record.rowType === 'ad_hoc'
              ? t('contractReports.profitability.rowTypes.adHoc', { defaultValue: 'Ad-hoc' })
              : t('contractReports.profitability.rowTypes.unattributed', { defaultValue: 'Unattributed' })}
          </Badge>
        )}
      </div>
    ),
  });

  const ticketColumns: ColumnDefinition<TicketProfitabilityRow>[] = metricColumns<TicketProfitabilityRow>({
    title: t('contractReports.profitability.table.ticket', { defaultValue: 'Ticket' }),
    dataIndex: 'title',
    render: (_value: string | null, record: TicketProfitabilityRow) => (
      <div className="flex flex-col">
        <span className="font-medium">{ticketLabel(record, t)}</span>
        <span className="text-xs text-muted-foreground">
          {t('contractReports.profitability.formats.billableHours', {
            defaultValue: '{{value}} billable hrs',
            value: (record.billableMinutes / 60).toFixed(1),
          })}
        </span>
      </div>
    ),
  });

  const ticketColumnsWithStatus: ColumnDefinition<TicketProfitabilityRow>[] = [
    ...ticketColumns,
    {
      title: t('contractReports.profitability.table.attribution', { defaultValue: 'Attribution' }),
      dataIndex: 'attribution',
      render: (value: TicketProfitabilityRow['attribution'], record: TicketProfitabilityRow) => (
        <div className="flex items-center gap-2">
          <Badge variant={value === 'exact' ? 'success' : value === 'allocated' ? 'warning' : 'secondary'}>
            {attributionLabel(value, t)}
          </Badge>
          {record.uncosted && (
            <Badge variant="error">
              {t('contractReports.profitability.status.uncosted', { defaultValue: 'Uncosted' })}
            </Badge>
          )}
        </div>
      ),
    },
  ];

  // Print mirrors the on-screen drill-down, but renders every row — the screen tables paginate at 10.
  const printMetricColumns = <T extends ProfitabilityMetricFields>(
    nameColumn: PrintableTableColumn<T>
  ): PrintableTableColumn<T>[] => [
    nameColumn,
    {
      key: 'revenue',
      header: t('contractReports.profitability.table.revenue', { defaultValue: 'Revenue' }),
      render: (row) => formatCents(row.revenue),
    },
    {
      key: 'laborCost',
      header: t('contractReports.profitability.table.laborCost', { defaultValue: 'Labor Cost' }),
      render: (row) => formatCents(row.laborCost),
    },
    {
      key: 'materialCost',
      header: t('contractReports.profitability.table.materialCost', { defaultValue: 'Material Cost' }),
      render: (row) => formatCents(row.materialCost),
    },
    {
      key: 'margin',
      header: t('contractReports.profitability.table.margin', { defaultValue: 'Margin' }),
      render: (row) => formatCents(row.margin),
    },
    {
      key: 'marginPct',
      header: t('contractReports.profitability.table.marginPct', { defaultValue: 'Margin %' }),
      render: (row) => formatPercent(row.marginPct),
    },
    {
      key: 'hours',
      header: t('contractReports.profitability.table.hours', { defaultValue: 'Hours' }),
      render: (row) => formatHours(row.totalMinutes),
    },
    {
      key: 'ehr',
      header: t('contractReports.profitability.table.ehr', { defaultValue: 'EHR' }),
      render: (row) => formatRate(row.effectiveHourlyRate),
    },
  ];

  const printClientColumns = printMetricColumns<ClientProfitabilityRow>({
    key: 'client',
    header: t('contractReports.profitability.table.client', { defaultValue: 'Client' }),
    render: (row) => row.clientName,
  });

  const printAgreementColumns = printMetricColumns<AgreementProfitabilityRow>({
    key: 'agreement',
    header: t('contractReports.profitability.table.agreement', { defaultValue: 'Agreement' }),
    render: (row) => rowName(row),
  });

  const printTicketColumns: PrintableTableColumn<TicketProfitabilityRow>[] = [
    ...printMetricColumns<TicketProfitabilityRow>({
      key: 'ticket',
      header: t('contractReports.profitability.table.ticket', { defaultValue: 'Ticket' }),
      render: (row) => ticketLabel(row, t),
    }),
    {
      key: 'attribution',
      header: t('contractReports.profitability.table.attribution', { defaultValue: 'Attribution' }),
      render: (row) => (
        row.uncosted
          ? t('contractReports.profitability.formats.attributionUncosted', {
            defaultValue: '{{attribution}} (uncosted)',
            attribution: attributionLabel(row.attribution, t),
          })
          : attributionLabel(row.attribution, t)
      ),
    },
  ];

  const printLineColumns: PrintableTableColumn<ContractLineProfitabilityRow>[] = [
    {
      key: 'line',
      header: t('contractReports.profitability.table.contractLine', { defaultValue: 'Line' }),
      render: (row) => (
        row.rowType === 'unassigned'
          ? t('contractReports.profitability.formats.unassignedLine', {
            defaultValue: '{{line}} (unassigned)',
            line: row.contractLineName,
          })
          : row.contractLineName
      ),
    },
    {
      key: 'revenue',
      header: t('contractReports.profitability.table.revenue', { defaultValue: 'Revenue' }),
      render: (row) => formatCents(row.revenue),
    },
    {
      key: 'cost',
      header: t('contractReports.profitability.table.cost', { defaultValue: 'Cost' }),
      render: (row) => formatCents(row.laborCost + row.materialCost),
    },
    {
      key: 'margin',
      header: t('contractReports.profitability.table.margin', { defaultValue: 'Margin' }),
      render: (row) => formatCents(row.margin),
    },
    {
      key: 'hours',
      header: t('contractReports.profitability.table.hours', { defaultValue: 'Hours' }),
      render: (row) => formatHours(row.totalMinutes),
    },
  ];

  const selectedAgreementKey = selectedAgreement?.clientContractId ?? null;
  const visibleTickets = tickets.filter((ticket) => (
    !selectedAgreementKey || ticket.clientContractId === selectedAgreementKey
  ));

  const summaryWarnings = summary ? warningItems(summary, t) : [];

  const expandedAgreementRows = agreements.filter(
    (agreement) => expandedAgreements.has(agreement.clientContractId ?? agreement.rowType)
  );

  const printDateRange = t('contractReports.profitability.print.dateRange', {
    defaultValue: '{{start}} to {{end}}',
    start: formatDate(dateRange.startDate),
    end: formatDate(dateRange.endDate),
  });

  const applyDateRange = (event: React.FormEvent) => {
    event.preventDefault();
    setSelectedClient(null);
    setSelectedAgreement(null);
    setOwnRange(draftRange);
  };

  if (loading) {
    return (
      <div className="space-y-4" id="profitability-report-loading">
        <Skeleton className="h-8 w-64" />
        <div className="grid grid-cols-1 md:grid-cols-3 xl:grid-cols-6 gap-3">
          {Array.from({ length: 6 }).map((_, index) => (
            <Skeleton key={`profitability-summary-skeleton-${index}`} className="h-24 w-full" />
          ))}
        </div>
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (noAccess) {
    return (
      <p id="profitability-no-access" className="text-sm text-[rgb(var(--color-text-600))]">
        {noAccess}
      </p>
    );
  }

  if (error) {
    return (
      <Alert variant="destructive" id="profitability-error-alert">
        <AlertDescription>
          <p className="font-semibold mb-1">
            {t('contractReports.profitability.errors.title', { defaultValue: 'Error Loading Profitability' })}
          </p>
          <p>{error}</p>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="space-y-5" id="profitability-report">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        {/* Hosted, the hub's header already names the report and describes it; a second title and
            description under it was this pane's alone among the hosted ones. The timing note the title
            carries is not repeated there, so it stays, beside the figures it qualifies. */}
        {hosted ? (
          <p className="text-sm text-muted-foreground">
            {t('contractReports.profitability.timingTooltip', {
              defaultValue: 'Revenue is filtered by invoice date. Labor cost is filtered by work date. Billed material cost follows invoice date; unbilled material cost follows created date.',
            })}
          </p>
        ) : (
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-lg font-semibold">
              {t('contractReports.sections.profitability.title', { defaultValue: 'Profitability Report' })}
            </h3>
            <span
              title={t('contractReports.profitability.timingTooltip', {
                defaultValue: 'Revenue is filtered by invoice date. Labor cost is filtered by work date. Billed material cost follows invoice date; unbilled material cost follows created date.',
              })}
            >
              <Info className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            </span>
          </div>
          <p className="text-sm text-muted-foreground">
            {t('contractReports.sections.profitability.description', {
              defaultValue: 'Client, agreement, and ticket margin using configured internal labor cost rates.',
            })}
          </p>
        </div>
        )}

        {hosted ? null : (
        <form className="flex flex-wrap items-end gap-2" onSubmit={applyDateRange}>
          <div className="space-y-1">
            <Label htmlFor="profitability-start-date">{t('contractReports.profitability.filters.startDate', { defaultValue: 'Start Date' })}</Label>
            <DatePicker
              id="profitability-start-date"
              label={t('contractReports.profitability.filters.startDate', { defaultValue: 'Start Date' })}
              placeholder={t('contractReports.profitability.filters.startDate', { defaultValue: 'Start Date' })}
              clearable
              className="w-full"
              value={dateFromString(draftRange.startDate)}
              onChange={(date) => setDraftRange((current) => ({ ...current, startDate: dateToString(date) }))}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="profitability-end-date">{t('contractReports.profitability.filters.endDate', { defaultValue: 'End Date' })}</Label>
            <DatePicker
              id="profitability-end-date"
              label={t('contractReports.profitability.filters.endDate', { defaultValue: 'End Date' })}
              placeholder={t('contractReports.profitability.filters.endDate', { defaultValue: 'End Date' })}
              clearable
              className="w-full"
              value={dateFromString(draftRange.endDate)}
              onChange={(date) => setDraftRange((current) => ({ ...current, endDate: dateToString(date) }))}
            />
          </div>
          <Button id="profitability-apply-date-range" type="submit">
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {t('contractReports.profitability.actions.apply', { defaultValue: 'Apply' })}
          </Button>
          <PrintButton id="profitability-print" type="button" variant="outline" />
        </form>
        )}
      </div>

      {summary && !summary.costRatesConfigured && (
        <Alert id="profitability-cost-rates-empty-state">
          <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <span>
              {t('contractReports.profitability.empty.costRates', {
                defaultValue: 'Cost rates are not configured. Labor hours are shown as uncosted until a tenant default or user rate exists.',
              })}
            </span>
            <Button id="profitability-settings-link" asChild size="sm" variant="secondary">
              <Link href="/msp/settings?tab=billing&section=cost-rates">
                <Settings className="h-4 w-4" aria-hidden="true" />
                {t('contractReports.profitability.actions.configureCostRates', { defaultValue: 'Configure Cost Rates' })}
              </Link>
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {summaryWarnings.length > 0 && (
        <Alert id="profitability-warning-alert">
          <AlertDescription>
            <p className="font-medium mb-1">
              {t('contractReports.profitability.warnings.title', { defaultValue: 'Report warnings' })}
            </p>
            <p className="text-sm">{summaryWarnings.join(t('contractReports.profitability.formats.listSeparator', { defaultValue: ', ' }))}</p>
          </AlertDescription>
        </Alert>
      )}

      {summary && (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-6 gap-3">
          {[
            [t('contractReports.profitability.summary.revenue', { defaultValue: 'Revenue' }), formatCents(summary.revenue)],
            [t('contractReports.profitability.summary.laborCost', { defaultValue: 'Labor Cost' }), formatCents(summary.laborCost)],
            [t('contractReports.profitability.summary.materialCost', { defaultValue: 'Material Cost' }), formatCents(summary.materialCost)],
            [t('contractReports.profitability.summary.margin', { defaultValue: 'Margin' }), formatCents(summary.margin)],
            [t('contractReports.profitability.summary.marginPct', { defaultValue: 'Margin %' }), formatPercent(summary.marginPct)],
            [t('contractReports.profitability.summary.ehr', { defaultValue: 'Effective Hourly Rate' }), formatRate(summary.effectiveHourlyRate)],
          ].map(([label, value]) => (
            <Card key={label} className="p-4">
              <p className="text-xs text-muted-foreground">{label}</p>
              <p className="text-xl font-semibold mt-1">{value}</p>
            </Card>
          ))}
        </div>
      )}

      <Card className="p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-4">
          <div>
            <h4 className="font-semibold">{t('contractReports.profitability.sections.clients', { defaultValue: 'Clients' })}</h4>
            <p className="text-sm text-muted-foreground">
              {t('contractReports.profitability.sections.clientsDescription', { defaultValue: 'Select a client to drill into agreements and tickets.' })}
            </p>
          </div>
          {selectedClient && (
            <Button
              id="profitability-clear-client"
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setSelectedClient(null)}
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              {t('contractReports.profitability.actions.clearClient', { defaultValue: 'All Clients' })}
            </Button>
          )}
        </div>
        {clients.length === 0 ? (
          <p className="text-sm text-muted-foreground py-8 text-center">
            {t('contractReports.profitability.empty.clients', { defaultValue: 'No client profitability data available for this range.' })}
          </p>
        ) : (
          <DataTable
            id="profitability-client-table"
            data={clients}
            columns={clientColumns}
            pagination
            pageSize={10}
            initialSorting={[{ id: 'marginPct', desc: false }]}
            onRowClick={(row) => {
              setSelectedClient(row);
              setSelectedAgreement(null);
            }}
            rowClassName={(record) => record.clientId === selectedClient?.clientId ? 'bg-[rgb(var(--color-primary-50))]' : ''}
          />
        )}
      </Card>

      {selectedClient && (
        <Card className="p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-4">
            <div>
              <h4 className="font-semibold">
                {t('contractReports.profitability.sections.agreements', {
                  defaultValue: 'Agreements for {{client}}',
                  client: selectedClient.clientName,
                })}
              </h4>
              <p className="text-sm text-muted-foreground">
                {t('contractReports.profitability.sections.agreementsDescription', { defaultValue: 'Ad-hoc and unattributed rows are included so totals reconcile.' })}
              </p>
            </div>
            {selectedAgreement && (
              <Button
                id="profitability-clear-agreement"
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setSelectedAgreement(null)}
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                {t('contractReports.profitability.actions.clearAgreement', { defaultValue: 'All Agreements' })}
              </Button>
            )}
          </div>
          <DataTable
            id="profitability-agreement-table"
            data={agreements}
            columns={agreementColumns}
            pagination
            pageSize={10}
            onRowClick={(row) => setSelectedAgreement(row)}
            rowClassName={(record) => (
              (record.clientContractId ?? record.rowType) === (selectedAgreement?.clientContractId ?? selectedAgreement?.rowType)
              ? 'bg-[rgb(var(--color-primary-50))]'
                : ''
            )}
          />

          {agreements
            .filter((agreement) => expandedAgreements.has(agreement.clientContractId ?? agreement.rowType))
            .map((agreement) => (
              <div key={`lines-${agreement.clientContractId ?? agreement.rowType}`} className="mt-4 overflow-x-auto">
                <h5 className="text-sm font-semibold mb-2">
                  {t('contractReports.profitability.sections.linesForAgreement', {
                    defaultValue: 'Contract lines for {{agreement}}',
                    agreement: rowName(agreement),
                  })}
                </h5>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-[rgb(var(--color-border-200))] text-left">
                      <th className="py-2 pr-3">{t('contractReports.profitability.table.contractLine', { defaultValue: 'Line' })}</th>
                      <th className="py-2 pr-3">{t('contractReports.profitability.table.revenue', { defaultValue: 'Revenue' })}</th>
                      <th className="py-2 pr-3">{t('contractReports.profitability.table.cost', { defaultValue: 'Cost' })}</th>
                      <th className="py-2 pr-3">{t('contractReports.profitability.table.margin', { defaultValue: 'Margin' })}</th>
                      <th className="py-2 pr-3">{t('contractReports.profitability.table.hours', { defaultValue: 'Hours' })}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {agreement.lines.length === 0 ? (
                      <tr>
                        <td className="py-3 text-muted-foreground" colSpan={5}>
                          {t('contractReports.profitability.empty.lines', { defaultValue: 'No line-level detail for this row.' })}
                        </td>
                      </tr>
                    ) : agreement.lines.map((line: ContractLineProfitabilityRow) => (
                      <tr key={line.contractLineId ?? line.rowType} className="border-b border-[rgb(var(--color-border-100))]">
                        <td className="py-2 pr-3">
                          <span>{line.contractLineName}</span>
                          {line.rowType === 'unassigned' && (
                            <Badge className="ml-2" variant="secondary">
                              {t('contractReports.profitability.rowTypes.unassigned', { defaultValue: 'Unassigned' })}
                            </Badge>
                          )}
                        </td>
                        <td className="py-2 pr-3">{formatCents(line.revenue)}</td>
                        <td className="py-2 pr-3">{formatCents(line.laborCost + line.materialCost)}</td>
                        <td className="py-2 pr-3">{formatCents(line.margin)}</td>
                        <td className="py-2 pr-3">{formatHours(line.totalMinutes)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
        </Card>
      )}

      {selectedClient && (
        <Card className="p-5">
          <div className="mb-4">
            <h4 className="font-semibold">{t('contractReports.profitability.sections.tickets', { defaultValue: 'Tickets' })}</h4>
            <p className="text-sm text-muted-foreground">
              {selectedAgreement
                ? t('contractReports.profitability.sections.ticketsForAgreement', {
                  defaultValue: 'Ticket cost and revenue for {{agreement}}.',
                  agreement: rowName(selectedAgreement),
                })
                : t('contractReports.profitability.sections.ticketsDescription', { defaultValue: 'Ticket-level labor, material cost, attributed revenue, and margin.' })}
            </p>
          </div>
          {visibleTickets.length === 0 ? (
            <p className="text-sm text-muted-foreground py-8 text-center">
              {t('contractReports.profitability.empty.tickets', { defaultValue: 'No ticket profitability data available for this selection.' })}
            </p>
          ) : (
            <DataTable
              id="profitability-ticket-table"
              data={visibleTickets}
              columns={ticketColumnsWithStatus}
              pagination
              pageSize={10}
            />
          )}
        </Card>
      )}

      <div className="app-print-root app-print-only" id="profitability-report-print">
        <PrintableDetailHeader
          title={t('contractReports.sections.profitability.title', { defaultValue: 'Profitability Report' })}
          subtitle={printDateRange}
          fields={[
            {
              label: t('contractReports.profitability.print.client', { defaultValue: 'Client' }),
              value: selectedClient
                ? selectedClient.clientName
                : t('contractReports.profitability.print.allClients', { defaultValue: 'All clients' }),
            },
            {
              label: t('contractReports.profitability.print.agreement', { defaultValue: 'Agreement' }),
              value: selectedAgreement
                ? rowName(selectedAgreement)
                : t('contractReports.profitability.print.allAgreements', { defaultValue: 'All agreements' }),
            },
            {
              label: t('contractReports.profitability.print.currency', { defaultValue: 'Currency' }),
              value: currencyCode,
            },
          ]}
        />

        {summary && (
          <PrintableSummary
            metrics={[
              { label: t('contractReports.profitability.summary.revenue', { defaultValue: 'Revenue' }), value: formatCents(summary.revenue) },
              { label: t('contractReports.profitability.summary.laborCost', { defaultValue: 'Labor Cost' }), value: formatCents(summary.laborCost) },
              { label: t('contractReports.profitability.summary.materialCost', { defaultValue: 'Material Cost' }), value: formatCents(summary.materialCost) },
              { label: t('contractReports.profitability.summary.margin', { defaultValue: 'Margin' }), value: formatCents(summary.margin) },
              { label: t('contractReports.profitability.summary.marginPct', { defaultValue: 'Margin %' }), value: formatPercent(summary.marginPct) },
              { label: t('contractReports.profitability.summary.ehr', { defaultValue: 'Effective Hourly Rate' }), value: formatRate(summary.effectiveHourlyRate) },
            ]}
          />
        )}

        {summaryWarnings.length > 0 && (
          <section className="app-print-table-section" style={{ marginBottom: '10pt' }}>
            <header className="app-print-table-header">
              <h2>{t('contractReports.profitability.warnings.title', { defaultValue: 'Report warnings' })}</h2>
            </header>
            <p>{summaryWarnings.join(t('contractReports.profitability.formats.listSeparator', { defaultValue: ', ' }))}</p>
          </section>
        )}

        {summary && !summary.costRatesConfigured && (
          <section className="app-print-table-section" style={{ marginBottom: '10pt' }}>
            <p>
              {t('contractReports.profitability.empty.costRates', {
                defaultValue: 'Cost rates are not configured. Labor hours are shown as uncosted until a tenant default or user rate exists.',
              })}
            </p>
          </section>
        )}

        <PrintableTable
          title={t('contractReports.profitability.sections.clients', { defaultValue: 'Clients' })}
          rows={clients}
          columns={printClientColumns}
          getRowKey={(row) => row.clientId ?? row.clientName}
          emptyMessage={t('contractReports.profitability.empty.clients', {
            defaultValue: 'No client profitability data available for this range.',
          })}
        />

        {selectedClient && (
          <>
            <PrintableTable
              title={t('contractReports.profitability.sections.agreements', {
                defaultValue: 'Agreements for {{client}}',
                client: selectedClient.clientName,
              })}
              rows={agreements}
              columns={printAgreementColumns}
              getRowKey={(row) => row.clientContractId ?? row.rowType}
              emptyMessage={t('contractReports.profitability.empty.agreements', {
                defaultValue: 'No agreement profitability data available for this selection.',
              })}
            />

            {expandedAgreementRows.map((agreement) => (
              <PrintableTable
                key={`print-lines-${agreement.clientContractId ?? agreement.rowType}`}
                title={t('contractReports.profitability.sections.linesForAgreement', {
                  defaultValue: 'Contract lines for {{agreement}}',
                  agreement: rowName(agreement),
                })}
                rows={agreement.lines}
                columns={printLineColumns}
                getRowKey={(row) => row.contractLineId ?? row.rowType}
                emptyMessage={t('contractReports.profitability.empty.lines', {
                  defaultValue: 'No line-level detail for this row.',
                })}
              />
            ))}

            <PrintableTable
              title={t('contractReports.profitability.sections.tickets', { defaultValue: 'Tickets' })}
              rows={visibleTickets}
              columns={printTicketColumns}
              getRowKey={(row) => row.ticketId}
              emptyMessage={t('contractReports.profitability.empty.tickets', {
                defaultValue: 'No ticket profitability data available for this selection.',
              })}
            />
          </>
        )}
      </div>
    </div>
  );
};

/** Summary, per-client and per-agreement margin for the loaded range. Money in major units. */
export function buildProfitabilityCsv(
  data: {
    summary: ProfitabilitySummary;
    clients: ClientProfitabilityRow[];
    agreements: AgreementProfitabilityRow[];
    tickets: TicketProfitabilityRow[];
  },
  range: DateRange,
  t: Translator,
): CsvDocument {
  const metricHeaders = [
    t('reportsPage.table.revenue', { defaultValue: 'Revenue' }),
    t('reportsPage.table.laborCost', { defaultValue: 'Labor cost' }),
    t('reportsPage.table.materialCost', { defaultValue: 'Material cost' }),
    t('reportsPage.table.margin', { defaultValue: 'Margin' }),
    t('reportsPage.table.marginPercent', { defaultValue: 'Margin %' }),
    t('reportsPage.table.hours', { defaultValue: 'Hours' }),
  ];
  const metrics = (row: ProfitabilityMetricFields) => [
    row.revenue / 100,
    row.laborCost / 100,
    row.materialCost / 100,
    row.margin / 100,
    row.marginPct ?? '',
    Math.round((row.totalMinutes / 60) * 10) / 10,
  ];

  return {
    filename: csvFilename(['profitability', range.startDate, range.endDate]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.profitability.title', { defaultValue: 'Profitability' }),
        headers: [t('reportsPage.table.scope', { defaultValue: 'Scope' }), ...metricHeaders],
        rows: [[t('reportsPage.table.total', { defaultValue: 'Total' }), ...metrics(data.summary)]],
      },
      {
        title: t('reportsPage.sections.profitabilityByClient', { defaultValue: 'Profitability by client' }),
        headers: [t('reportsPage.table.client', { defaultValue: 'Client' }), ...metricHeaders],
        rows: data.clients.map((row) => [row.clientName, ...metrics(row)]),
      },
      {
        title: t('reportsPage.sections.profitabilityByAgreement', { defaultValue: 'Profitability by agreement' }),
        headers: [
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.table.contract', { defaultValue: 'Contract' }),
          ...metricHeaders,
        ],
        rows: data.agreements.map((row) => [row.clientName, row.contractName, ...metrics(row)]),
      },
    ],
  };
}

export default ProfitabilityReport;
