'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { BentoTile } from '@alga-psa/ui/components/bento/BentoTile';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { getContractOverview } from '@alga-psa/billing/actions/contractActions';
import type { IContractOverview, IContractLineOverview } from '@alga-psa/billing/actions/contractActions';
import { Package, Clock, Activity, Coins, Layers3, ChevronDown, ChevronRight, Edit } from 'lucide-react';
import { getContractLineBillingTimingLabel } from './contractLineBillingTimingLabel';
import { unitFixedServiceAmountCents } from '../../../lib/fixedServiceBasis';
import { BillingTermsSection } from './BillingTermsSection';
import { UsageLegacyTransitionDialog, type UsageLegacyTransitionMode } from './UsageLegacyTransitionDialog';
import { currencyFractionDigits, fromMinorUnits } from '@alga-psa/core/formatters';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFormatBillingFrequency, useFormatContractLineType } from '@alga-psa/billing/hooks/useBillingEnumOptions';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface ContractOverviewProps {
  contractId: string;
  onNavigateToLines?: () => void;
  /** Opens the Contract Lines tab with this line expanded and in edit mode. Omit (or set isReadOnly) to hide the Edit action. */
  onEditLine?: (contractLineId: string) => void;
  isReadOnly?: boolean;
}

const getTypeIcon = (type: 'Fixed' | 'Hourly' | 'Usage') => {
  switch (type) {
    case 'Fixed':
      return <Package className="h-4 w-4 text-blue-600" />;
    case 'Hourly':
      return <Clock className="h-4 w-4 text-emerald-600" />;
    case 'Usage':
      return <Activity className="h-4 w-4 text-orange-600" />;
  }
};

const getTypeBadgeVariant = (type: 'Fixed' | 'Hourly' | 'Usage'): 'info' | 'success' | 'warning' => {
  switch (type) {
    case 'Fixed':
      return 'info';
    case 'Hourly':
      return 'success';
    case 'Usage':
      return 'warning';
  }
};

// A member reads as recurring seats (quantity x unit rate) when it is explicitly
// unit-priced OR a catalog product: the engine bills products per unit whatever
// their stored pricing_basis, so a legacy 'bundle' product row must never be
// captioned as an "allocation of the bundle price".
const billedPerUnit = (service: { pricing_basis: 'unit' | 'bundle' | null; item_kind?: string | null }): boolean =>
  service.pricing_basis === 'unit' || service.item_kind === 'product';

const ContractLineCard: React.FC<{
  line: IContractLineOverview;
  isExpanded: boolean;
  onToggle: () => void;
  currencyCode: string;
  clientId: string | null;
  /** `clients.billing_cycle`: what a client-cadence line is actually billed on. */
  clientBillingCycle: string | null;
  formatCurrencyCents: (cents: number | null, currencyCode: string) => string;
  formatFrequencyLabel: (frequency: string) => string;
  formatServiceCountLabel: (count: number) => string;
  formatContractLineType: (value: string) => string;
  billingTimingLabel: string;
  inactiveLabel: string;
  editLabel?: string;
  onEditLine?: () => void;
  includedServicesLabel: string;
  noServicesConfiguredLabel: string;
  billedOnRecordedUsageLabel: string;
  billedOnPeriodCountLabel: string;
  recurringSeatsLabel: (quantity: number, rate: string, amount: string) => string;
  recurringSeatsCatalogRateLabel: (quantity: number) => string;
  bundleAllocationLabel: string;
  previouslyConfiguredQuantityLabel: (quantity: number) => string;
  setUpRecurringSeatsLabel: string;
  reportPeriodCountLabel: string;
  onStartLegacyTransition: (
    mode: UsageLegacyTransitionMode,
    service: IContractLineOverview['services'][number],
    line: IContractLineOverview,
  ) => void;
}> = ({
  line,
  isExpanded,
  onToggle,
  currencyCode,
  clientId,
  clientBillingCycle,
  formatCurrencyCents,
  formatFrequencyLabel,
  formatServiceCountLabel,
  formatContractLineType,
  billingTimingLabel,
  inactiveLabel,
  editLabel,
  onEditLine,
  includedServicesLabel,
  noServicesConfiguredLabel,
  billedOnRecordedUsageLabel,
  billedOnPeriodCountLabel,
  recurringSeatsLabel,
  recurringSeatsCatalogRateLabel,
  bundleAllocationLabel,
  previouslyConfiguredQuantityLabel,
  setUpRecurringSeatsLabel,
  reportPeriodCountLabel,
  onStartLegacyTransition,
}) => {
  const { t } = useTranslation('msp/contracts');
  const { formatDate } = useFormatters();
  // The server resolves every Fixed line's amount with the shared valuation —
  // the rate the engine would bill this period, including an active pricing
  // schedule — so a line header can never disagree with the contract's monthly
  // value beside it (a 500.00 line under a 900.00 schedule printed 500.00). The
  // line's own rate is the fallback for a template, which has no contract rows
  // to value. A line billing product members is quantity x rate: its line rate
  // (a historical 0.00 placeholder) is never printed in place of an unresolved
  // amount -- no amount beats a wrong A$0.00.
  const hasProductMembers = line.services.some((service) => service.item_kind === 'product');
  const headerAmountCents = hasProductMembers
    ? (line.recurring_amount ?? null)
    : (line.recurring_amount ?? line.base_rate);
  // A client-cadence line bills once per CLIENT billing period, or per period of
  // its billing profile's own cycle; the engine never reads its stored
  // frequency, so the row states the cycle it is billed on.
  const clientCadenceCycle = line.profile_billing_cycle ?? clientBillingCycle;
  const billedFrequency =
    (line.cadence_owner ?? 'client') === 'client' && clientCadenceCycle
      ? clientCadenceCycle
      : line.billing_frequency;
  return (
    <div className="border border-[rgb(var(--color-border-200))] rounded-lg overflow-hidden">
      <div className="flex items-center">
      <button
        type="button"
        id={`contract-overview-line-toggle-${line.contract_line_id}`}
        onClick={onToggle}
        className="flex-1 min-w-0 flex items-center justify-between p-card hover:bg-muted transition-colors text-left"
      >
        <div className="flex items-center gap-block">
          {getTypeIcon(line.contract_line_type)}
          <div>
            <div className="font-medium text-[rgb(var(--color-text-900))]">{line.contract_line_name}</div>
            <div className="flex items-center gap-toolbar text-sm text-muted-foreground">
              <Badge variant={getTypeBadgeVariant(line.contract_line_type)} className="text-xs">
                {formatContractLineType(line.display_kind ?? line.contract_line_type)}
              </Badge>
              {line.is_active === false && (
                <Badge variant="default-muted" className="text-xs" data-testid={`overview-line-inactive-${line.contract_line_id}`}>
                  {inactiveLabel}
                </Badge>
              )}
              <span>•</span>
              <span>{formatFrequencyLabel(billedFrequency)}</span>
              <span>•</span>
              <span data-testid={`overview-line-billing-timing-${line.contract_line_id}`}>{billingTimingLabel}</span>
              {line.contract_line_type === 'Fixed' && headerAmountCents !== null && (
                <>
                  <span>•</span>
                  <span className="font-medium text-[rgb(var(--color-text-700))]">{formatCurrencyCents(headerAmountCents, currencyCode)}</span>
                </>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-toolbar">
          {line.services.length > 0 && (
            <span className="text-sm text-muted-foreground">
              {formatServiceCountLabel(line.services.length)}
            </span>
          )}
          {isExpanded ? (
            <ChevronDown className="h-4 w-4 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-4 w-4 text-muted-foreground" />
          )}
        </div>
      </button>
      {onEditLine && (
        <button
          type="button"
          id={`contract-overview-edit-line-${line.contract_line_id}`}
          aria-label={`${editLabel} ${line.contract_line_name}`}
          onClick={onEditLine}
          className="flex items-center gap-label mr-toolbar px-2 py-1 text-xs text-blue-600 hover:text-blue-800 hover:bg-muted rounded"
        >
          <Edit className="h-3.5 w-3.5" />
          {editLabel}
        </button>
      )}
      </div>

      {isExpanded && line.services.length > 0 && (
        <div className="border-t border-[rgb(var(--color-border-200))] bg-muted p-card">
          <div className="text-xs uppercase tracking-wide text-muted-foreground mb-head">{includedServicesLabel}</div>
          <div className="space-y-head">
            {line.services.map((service) => (
              <div
                key={service.service_id}
                className="flex items-center justify-between bg-card rounded border border-[rgb(var(--color-border-100))] px-card-x py-list-row"
              >
                <span className="text-sm text-[rgb(var(--color-text-700))]">
                  {service.service_name}
                  {service.repair_effective_from && (
                    <span
                      className="block text-xs text-muted-foreground"
                      data-testid={`repair-starts-${service.service_id}`}
                    >
                      {t('contractLines.services.repairStartsFrom', {
                        defaultValue: 'Charged from the first billing period that starts on or after {{date}}. Earlier periods keep their previous charges.',
                        date: formatDate(service.repair_effective_from),
                      })}
                    </span>
                  )}
                </span>
                <div className="flex items-center gap-toolbar text-sm text-muted-foreground flex-wrap justify-end">
                  {/* The quantity source is named per billing intent: a
                      unit-priced fixed member is a recurring seat count billed
                      at a unit rate, a bundle member's quantity only allocates
                      the line total, and Usage bills records only. */}
                  {line.contract_line_type !== 'Usage' &&
                    billedPerUnit(service) &&
                    service.quantity != null && (
                      <span data-testid={`fixed-recurring-seats-${service.service_id}`}>
                        {(() => {
                          const unitRate = service.unit_rate ?? service.custom_rate;
                          return unitRate == null
                            ? recurringSeatsCatalogRateLabel(service.quantity)
                            : recurringSeatsLabel(
                                service.quantity,
                                formatCurrencyCents(unitRate, currencyCode),
                                formatCurrencyCents(
                                  unitFixedServiceAmountCents(service.quantity, unitRate),
                                  currencyCode,
                                ),
                              );
                        })()}
                      </span>
                    )}
                  {line.contract_line_type !== 'Usage' &&
                    !billedPerUnit(service) &&
                    service.quantity != null &&
                    service.quantity > 1 && (
                      <>
                        <span>x{service.quantity}</span>
                        <span
                          className="italic"
                          data-testid={`fixed-bundle-allocation-${service.service_id}`}
                        >
                          {bundleAllocationLabel}
                        </span>
                      </>
                    )}
                  {line.contract_line_type === 'Usage' && (
                    // Deep link carries the owning client and the service so
                    // Usage Tracking opens filtered to this exact obligation.
                    <>
                      <a
                        href={`/msp/billing?tab=usage-tracking${clientId ? `&clientId=${clientId}` : ''}&serviceId=${service.service_id}`}
                        className="italic underline decoration-dotted underline-offset-2 hover:text-[rgb(var(--color-text-700))]"
                        data-testid={`usage-recorded-usage-hint-${service.service_id}`}
                        onClick={(event) => event.stopPropagation()}
                        title={
                          service.measurement_mode === 'period_total'
                            ? billedOnPeriodCountLabel
                            : billedOnRecordedUsageLabel
                        }
                      >
                        {service.measurement_mode === 'period_total'
                          ? billedOnPeriodCountLabel
                          : billedOnRecordedUsageLabel}
                      </a>
                      {service.previouslyConfiguredQuantity != null &&
                        service.previouslyConfiguredQuantity > 0 && (
                          <span
                            className="flex items-center gap-toolbar italic text-muted-foreground"
                            data-testid={`usage-previously-configured-${service.service_id}`}
                          >
                            <span title={previouslyConfiguredQuantityLabel(service.previouslyConfiguredQuantity)}>
                              {previouslyConfiguredQuantityLabel(service.previouslyConfiguredQuantity)}
                            </span>
                            {/* Explicit, prospective transitions only: these
                                open a review dialog and write nothing until the
                                operator confirms there. */}
                            <button
                              type="button"
                              id={`usage-set-up-recurring-seats-${service.service_id}`}
                              className="not-italic underline decoration-dotted underline-offset-2 hover:text-[rgb(var(--color-text-700))]"
                              onClick={(event) => {
                                event.stopPropagation();
                                onStartLegacyTransition('recurring_seats', service, line);
                              }}
                            >
                              {setUpRecurringSeatsLabel}
                            </button>
                            <button
                              type="button"
                              id={`usage-report-period-count-${service.service_id}`}
                              className="not-italic underline decoration-dotted underline-offset-2 hover:text-[rgb(var(--color-text-700))]"
                              onClick={(event) => {
                                event.stopPropagation();
                                onStartLegacyTransition('period_count', service, line);
                              }}
                            >
                              {reportPeriodCountLabel}
                            </button>
                          </span>
                        )}
                    </>
                  )}
                  {/* A unit-priced row already states its rate inside the
                      seat calculation; repeating it here would read as a
                      second, separate amount. */}
                  {service.custom_rate !== null && !billedPerUnit(service) && (
                    <span className="font-medium text-[rgb(var(--color-text-700))]">
                      {line.contract_line_type === 'Hourly'
                        ? t('contractOverview.lines.hourlyRate', {
                            amount: formatCurrencyCents(service.custom_rate, currencyCode),
                            defaultValue: '{{amount}}/hr',
                          })
                        : formatCurrencyCents(service.custom_rate, currencyCode)}
                      {line.contract_line_type === 'Usage' && service.unit_of_measure && `/${service.unit_of_measure}`}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {isExpanded && line.services.length === 0 && (
        <div className="border-t border-[rgb(var(--color-border-200))] bg-muted p-card">
          <div className="text-sm text-muted-foreground italic">{noServicesConfiguredLabel}</div>
        </div>
      )}
    </div>
  );
};

export const ContractOverview: React.FC<ContractOverviewProps> = ({
  contractId,
  onNavigateToLines,
  onEditLine,
  isReadOnly = false,
}) => {
  const { t } = useTranslation('msp/contracts');
  const { formatCurrency, locale } = useFormatters();
  const formatBillingFrequency = useFormatBillingFrequency();
  const formatContractLineType = useFormatContractLineType();
  const [overview, setOverview] = useState<IContractOverview | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedLines, setExpandedLines] = useState<Set<string>>(new Set());
  const [legacyTransition, setLegacyTransition] = useState<{
    mode: UsageLegacyTransitionMode;
    serviceName: string;
    legacyQuantity: number;
    legacyRateCents: number | null;
    configId: string | null;
    contractLineId: string;
    serviceId: string;
  } | null>(null);

  useEffect(() => {
    loadOverview();
  }, [contractId]);

  const loadOverview = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const data = await getContractOverview(contractId);
      if (isReturnedActionError(data)) {
        setError(getErrorMessage(data));
        setOverview(null);
        return;
      }
      setOverview(data);
      // Auto-expand all lines if there are 3 or fewer
      if (data.contractLines.length <= 3) {
        setExpandedLines(new Set(data.contractLines.map(l => l.contract_line_id)));
      }
    } catch (err) {
      console.error('Error loading contract overview:', err);
      setError(
        err instanceof Error
          ? err.message
          : t('contractOverview.errors.failedToLoadOverview', { defaultValue: 'Failed to load overview' })
      );
    } finally {
      setIsLoading(false);
    }
  };

  const toggleLine = (lineId: string) => {
    setExpandedLines(prev => {
      const next = new Set(prev);
      if (next.has(lineId)) {
        next.delete(lineId);
      } else {
        next.add(lineId);
      }
      return next;
    });
  };

  const formatCurrencyCents = useCallback((cents: number | null, currencyCode: string): string => {
    if (cents === null) {
      return t('common.moneyPlaceholder', { defaultValue: '—' });
    }
    const digits = currencyFractionDigits(currencyCode, locale);
    return formatCurrency(fromMinorUnits(cents, locale, currencyCode), currencyCode, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  }, [formatCurrency, locale, t]);
  const formatFrequencyLabel = useCallback((value: string): string => {
    const formatted = formatBillingFrequency(value);
    if (formatted !== value) {
      return formatted;
    }
    return t(`contractOverview.frequency.${value}`, {
      defaultValue: value.replace(/_/g, ' '),
    });
  }, [formatBillingFrequency, t]);
  const formatServiceCountLabel = useCallback((count: number): string => (
    count === 1
      ? t('contractOverview.lines.serviceCountOne', { count, defaultValue: '{{count}} service' })
      : t('contractOverview.lines.serviceCountOther', { count, defaultValue: '{{count}} services' })
  ), [t]);
  const includedServicesLabel = t('contractOverview.lines.includedServices', { defaultValue: 'Included services' });
  const noServicesConfiguredLabel = t('contractOverview.lines.noServicesConfigured', { defaultValue: 'No services configured' });
  const billedOnRecordedUsageLabel = t('contractOverview.lines.billedOnRecordedUsage', { defaultValue: 'Billed on recorded usage' });
  const billedOnPeriodCountLabel = t('contractOverview.lines.billedOnPeriodCount', {
    defaultValue: 'Billed on the count reported for each period',
  });
  const previouslyConfiguredQuantityLabel = useCallback((quantity: number): string => (
    t('contractOverview.lines.previouslyConfiguredQuantity', {
      count: quantity,
      defaultValue: 'Previously configured quantity: {{count}} — not used for billing',
    })
  ), [t]);
  const recurringSeatsLabel = useCallback((quantity: number, rate: string, amount: string): string => (
    t('contractOverview.lines.recurringSeats', {
      count: quantity,
      rate,
      amount,
      defaultValue: '{{count}} × {{rate}} = {{amount}} (recurring seats)',
    })
  ), [t]);
  const recurringSeatsCatalogRateLabel = useCallback((quantity: number): string => (
    t('contractOverview.lines.recurringSeatsCatalogRate', {
      count: quantity,
      defaultValue: '{{count}} × catalog price (recurring seats)',
    })
  ), [t]);
  const bundleAllocationLabel = t('contractOverview.lines.bundleAllocation', {
    defaultValue: 'Allocation of the bundle price — not billable seats',
  });
  const setUpRecurringSeatsLabel = t('contractOverview.lines.setUpRecurringSeats', {
    defaultValue: 'Set up recurring seats',
  });
  const reportPeriodCountLabel = t('contractOverview.lines.reportPeriodCount', {
    defaultValue: 'Report a period count',
  });

  const handleStartLegacyTransition = useCallback((
    mode: UsageLegacyTransitionMode,
    service: IContractLineOverview['services'][number],
    line: IContractLineOverview,
  ) => {
    // Opening the review dialog is a read-only step; nothing is written until
    // the operator confirms inside it.
    setLegacyTransition({
      mode,
      serviceName: service.service_name,
      legacyQuantity: service.previouslyConfiguredQuantity ?? 0,
      legacyRateCents: service.custom_rate,
      configId: service.config_id,
      contractLineId: line.contract_line_id,
      serviceId: service.service_id,
    });
  }, []);

  if (isLoading) {
    return (
      <BentoTile id="contract-included-tile">
        <div className="space-y-field">
          <Skeleton className="h-5 w-48" />
          <div className="grid gap-block sm:grid-cols-3">
            <Skeleton className="h-20" />
            <Skeleton className="h-20" />
            <Skeleton className="h-20" />
          </div>
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </div>
      </BentoTile>
    );
  }

  if (error) {
    return (
      <BentoTile id="contract-included-tile">
        <p className="text-sm text-muted-foreground">{error}</p>
      </BentoTile>
    );
  }

  if (!overview) {
    return null;
  }

  const hasVariableComponents = overview.hasHourlyServices || overview.hasUsageServices;

  return (
    <BentoTile
      id="contract-included-tile"
      icon={<Layers3 className="h-4 w-4" />}
      title={t('contractOverview.title', { defaultValue: "What's included" })}
    >
      <div className="space-y-field">
        {/* Summary Stats */}
        <div className="grid gap-block sm:grid-cols-3">
          {/* Estimated Value */}
          <div className="bg-success/10 border border-success/30 rounded-lg p-card">
            <div className="flex items-center gap-toolbar text-sm text-success mb-label">
              <Coins className="h-4 w-4" />
              <span>{t('contractOverview.stats.estimatedMonthlyValue', { defaultValue: 'Est. monthly value' })}</span>
            </div>
            <div className="text-xl font-bold text-foreground">
              {overview.totalEstimatedMonthlyValue !== null ? (
                formatCurrencyCents(overview.totalEstimatedMonthlyValue, overview.currencyCode)
              ) : (
                <span className="text-base font-normal text-success">
                  {t('contractOverview.stats.variable', { defaultValue: 'Variable' })}
                </span>
              )}
            </div>
            {hasVariableComponents && overview.totalEstimatedMonthlyValue !== null && (
              <div className="text-xs text-success mt-help">
                {t('contractOverview.stats.variableSuffix', { defaultValue: '+ variable (hourly/usage)' })}
              </div>
            )}
          </div>

          {/* Contract Lines */}
          <div className="bg-muted border border-[rgb(var(--color-border-200))] rounded-lg p-card">
            <div className="flex items-center gap-toolbar text-sm text-muted-foreground mb-label">
              <Layers3 className="h-4 w-4" />
              <span>{t('contractOverview.stats.contractLines', { defaultValue: 'Contract lines' })}</span>
            </div>
            <div className="text-xl font-bold text-[rgb(var(--color-text-900))]">
              {overview.contractLines.filter((line) => line.is_active !== false).length}
            </div>
            {onNavigateToLines && (
              <button
                type="button"
                id="contract-overview-view-details"
                onClick={() => {
                  // A single line deep-links to it. The parent decides whether that
                  // opens edit mode (read-only contracts only expand it).
                  if (overview.contractLines.length === 1 && onEditLine) {
                    onEditLine(overview.contractLines[0].contract_line_id);
                  } else {
                    onNavigateToLines();
                  }
                }}
                className="text-xs text-blue-600 hover:text-blue-800 mt-help"
              >
                {t('contractOverview.stats.viewDetails', { defaultValue: 'View details' })} →
              </button>
            )}
          </div>

          {/* Services */}
          <div className="bg-muted border border-[rgb(var(--color-border-200))] rounded-lg p-card">
            <div className="flex items-center gap-toolbar text-sm text-muted-foreground mb-label">
              <Package className="h-4 w-4" />
              <span>{t('contractOverview.stats.totalServices', { defaultValue: 'Total services' })}</span>
            </div>
            <div className="text-xl font-bold text-[rgb(var(--color-text-900))]">
              {overview.serviceCount}
            </div>
            <div className="flex flex-wrap gap-label mt-help">
              {overview.hasFixedServices && (
                <Badge variant="info" className="text-xs">{formatContractLineType('Fixed')}</Badge>
              )}
              {overview.hasHourlyServices && (
                <Badge variant="success" className="text-xs">{formatContractLineType('Hourly')}</Badge>
              )}
              {overview.hasUsageServices && (
                <Badge variant="warning" className="text-xs">{formatContractLineType('Usage')}</Badge>
              )}
            </div>
          </div>
        </div>

        {/* Billing profile & payment terms, resolved live by the engine's own chains */}
        {overview.billingTrace && (
          <BillingTermsSection trace={overview.billingTrace} formatFrequency={formatFrequencyLabel} />
        )}

        {/* Contract Lines List */}
        {overview.contractLines.length > 0 ? (
          <div className="space-y-label">
            <div className="text-sm font-medium text-[rgb(var(--color-text-700))] flex items-center justify-between">
              <span>{t('contractOverview.stats.contractLines', { defaultValue: 'Contract lines' })}</span>
              {overview.contractLines.length > 3 && (
                <button
                  type="button"
                  onClick={() => {
                    if (expandedLines.size === overview.contractLines.length) {
                      setExpandedLines(new Set());
                    } else {
                      setExpandedLines(new Set(overview.contractLines.map(l => l.contract_line_id)));
                    }
                  }}
                  className="text-xs text-blue-600 hover:text-blue-800"
                >
                  {expandedLines.size === overview.contractLines.length
                    ? t('contractOverview.lines.collapseAll', { defaultValue: 'Collapse all' })
                    : t('contractOverview.lines.expandAll', { defaultValue: 'Expand all' })}
                </button>
              )}
            </div>
            <div className="space-y-head">
              {overview.contractLines.map((line) => (
                <ContractLineCard
                  key={line.contract_line_id}
                  line={line}
                  isExpanded={expandedLines.has(line.contract_line_id)}
                  onToggle={() => toggleLine(line.contract_line_id)}
                  currencyCode={overview.currencyCode}
                  clientId={overview.clientId ?? null}
                  clientBillingCycle={overview.clientBillingCycle ?? null}
                  formatCurrencyCents={formatCurrencyCents}
                  formatFrequencyLabel={formatFrequencyLabel}
                  formatServiceCountLabel={formatServiceCountLabel}
                  formatContractLineType={formatContractLineType}
                  billingTimingLabel={getContractLineBillingTimingLabel(t, line.contract_line_type, line.billing_timing)}
                  inactiveLabel={t('contractLines.inactive', { defaultValue: 'Inactive' })}
                  editLabel={t('common.actions.edit', { defaultValue: 'Edit' })}
                  onEditLine={onEditLine && !isReadOnly ? () => onEditLine(line.contract_line_id) : undefined}
                  includedServicesLabel={includedServicesLabel}
                  noServicesConfiguredLabel={noServicesConfiguredLabel}
                  billedOnRecordedUsageLabel={billedOnRecordedUsageLabel}
                  billedOnPeriodCountLabel={billedOnPeriodCountLabel}
                  recurringSeatsLabel={recurringSeatsLabel}
                  recurringSeatsCatalogRateLabel={recurringSeatsCatalogRateLabel}
                  bundleAllocationLabel={bundleAllocationLabel}
                  previouslyConfiguredQuantityLabel={previouslyConfiguredQuantityLabel}
                  setUpRecurringSeatsLabel={setUpRecurringSeatsLabel}
                  reportPeriodCountLabel={reportPeriodCountLabel}
                  onStartLegacyTransition={handleStartLegacyTransition}
                />
              ))}
            </div>
          </div>
        ) : (
          <div className="text-center p-empty bg-muted rounded-lg border border-dashed border-[rgb(var(--color-border-300))]">
            <Layers3 className="h-8 w-8 text-muted-foreground mx-auto mb-head" />
            <p className="text-muted-foreground font-medium">
              {t('contractOverview.lines.noContractLinesYet', { defaultValue: 'No contract lines yet' })}
            </p>
            <p className="text-sm text-muted-foreground mt-help">
              {t('contractOverview.lines.noContractLinesDescription', {
                defaultValue: "Add contract lines to define what's included in this contract",
              })}
            </p>
            {onNavigateToLines && (
              <button
                type="button"
                onClick={onNavigateToLines}
                className="mt-block text-sm text-blue-600 hover:text-blue-800 font-medium"
              >
                {t('contractOverview.lines.addContractLines', { defaultValue: 'Add contract lines' })} →
              </button>
            )}
          </div>
        )}

        {legacyTransition && (
          <UsageLegacyTransitionDialog
            isOpen
            mode={legacyTransition.mode}
            serviceName={legacyTransition.serviceName}
            legacyQuantity={legacyTransition.legacyQuantity}
            legacyRateCents={legacyTransition.legacyRateCents}
            configId={legacyTransition.configId}
            contractLineId={legacyTransition.contractLineId}
            serviceId={legacyTransition.serviceId}
            formatCurrencyCents={(cents) => formatCurrencyCents(cents, overview.currencyCode)}
            onClose={() => setLegacyTransition(null)}
            onTransitioned={() => {
              void loadOverview();
            }}
          />
        )}
      </div>
    </BentoTile>
  );
};

export default ContractOverview;
