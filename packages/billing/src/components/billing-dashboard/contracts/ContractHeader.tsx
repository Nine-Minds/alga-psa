'use client';

import React from 'react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { BentoTile } from '@alga-psa/ui/components/bento/BentoTile';
import { RecordHeading } from '@alga-psa/ui/components/RecordPage';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import type { ClientContractDerivedStatus, IContract } from '@alga-psa/types';
import type { IContractSummary } from '@alga-psa/billing/actions/contractActions';
import { Calendar, CalendarClock, FileCheck, Layers3, Coins } from 'lucide-react';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { useFormatBillingFrequency } from '@alga-psa/billing/hooks/useBillingEnumOptions';
import { useFormatClientBillingCycleLabel } from './ClientCadenceFrequencyNotice';
import { toCalendarDisplayDate } from '@alga-psa/core';

interface ContractHeaderProps {
  /** The back control of the page, first in the title row. */
  back?: React.ReactNode;
  /** Buttons of the first row. */
  actions?: React.ReactNode;
  contract: IContract;
  summary?: IContractSummary | null;
  liveStatus?: ClientContractDerivedStatus;
  /**
   * `clients.billing_cycle` when every line of this contract bills on the
   * client's schedule. The engine bills those lines once per client period and
   * never reads `contracts.billing_frequency`, so the stat states the cycle
   * being billed rather than a stored value nothing acts on.
   */
  billedClientBillingCycle?: string | null;
  /**
   * The single `billing_frequency` the lines bill on when they follow the
   * contract's OWN schedule. Quick add stores the client's cycle on the header
   * even when the preset it copied resolved to contract cadence, so the stat
   * reads the lines instead of that row.
   */
  billedLineFrequency?: string | null;
  /** Lines bill on more than one cadence; no single frequency describes them. */
  billedCadenceMixed?: boolean;
}

type SummaryStat = {
  label: string;
  value: string;
  icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
};

const formatNumber = (locale: string, value?: number, emptyLabel: string = '—'): string => {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return emptyLabel;
  }

  return value.toLocaleString(locale);
};

const ContractHeader: React.FC<ContractHeaderProps> = ({
  back,
  actions,
  contract,
  summary,
  liveStatus,
  billedClientBillingCycle,
  billedLineFrequency,
  billedCadenceMixed,
}) => {
  const { t } = useTranslation('msp/contracts');
  const { locale, formatDate } = useFormatters();
  // Calendar days (start/end) are pinned with toCalendarDisplayDate; updated_at is a
  // true instant and goes straight to formatDate.
  const formatCalendarDate = (value: string | Date | null | undefined, emptyLabel: string): string => {
    const displayDate = toCalendarDisplayDate(value);
    return displayDate ? formatDate(displayDate, { dateStyle: 'medium' }) : emptyLabel;
  };
  const formatBillingFrequency = useFormatBillingFrequency();
  // A client cycle is read from the cycle namespace: it has spellings
  // (bi-weekly, semi-annually) the line-frequency enum does not carry.
  const formatClientBillingCycleLabel = useFormatClientBillingCycleLabel();
  const emptyLabel = t('common.notAvailable', { defaultValue: '-' });
  const status = liveStatus ?? contract.status;
  const billedFrequencyLabel = billedCadenceMixed
    ? t('contractHeader.values.mixedFrequency', { defaultValue: 'Mixed' })
    : billedClientBillingCycle
      ? formatClientBillingCycleLabel(billedClientBillingCycle)
      : billedLineFrequency
        ? formatBillingFrequency(billedLineFrequency)
        : contract.billing_frequency
          ? formatBillingFrequency(contract.billing_frequency)
          : emptyLabel;
  const stats: SummaryStat[] = [
    {
      label: t('contractHeader.labels.billingFrequency', { defaultValue: 'Billing frequency' }),
      value: billedFrequencyLabel,
      icon: Calendar,
    },
    {
      label: t('contractHeader.labels.currency', { defaultValue: 'Currency' }),
      value: contract.currency_code || 'USD',
      icon: Coins,
    },
    {
      label: t('contractHeader.labels.contractLines', { defaultValue: 'Contract lines' }),
      value: summary ? formatNumber(locale, summary.contractLineCount, emptyLabel) : emptyLabel,
      icon: Layers3,
    },
    {
      label: t('contractHeader.labels.startDate', { defaultValue: 'Start date' }),
      value: summary?.earliestStartDate
        ? formatCalendarDate(summary.earliestStartDate, emptyLabel)
        : summary
          ? emptyLabel
          : emptyLabel,
      icon: Calendar,
    },
    {
      label: t('contractHeader.labels.endDate', { defaultValue: 'End date' }),
      value: summary
        ? summary.latestEndDate
          ? formatCalendarDate(summary.latestEndDate, emptyLabel)
          : summary.totalClientAssignments > 0
            ? t('contractHeader.values.ongoing', { defaultValue: 'Ongoing' })
            : emptyLabel
        : emptyLabel,
      icon: CalendarClock,
    },
    {
      label: t('contractHeader.labels.lastUpdated', { defaultValue: 'Last updated' }),
      value: contract.updated_at ? formatDate(contract.updated_at, { dateStyle: 'medium' }) : emptyLabel,
      icon: CalendarClock,
    },
  ];

  const hasSummary = Boolean(summary);

  return (
    <>
      <RecordHeading
        back={back}
        title={contract.contract_name}
        badges={(
          <>
            <Badge variant={
              status === 'active' ? 'success' :
              status === 'scheduled' ? 'info' :
              status === 'terminated' ? 'warning' :
              status === 'expired' ? 'error' :
              'default-muted'
            }>
              {status === 'active'
                ? t('contractHeader.status.active', { defaultValue: 'Active' })
                : status === 'scheduled'
                  ? t('contractHeader.status.scheduled', { defaultValue: 'Scheduled' })
                : status === 'terminated'
                  ? t('contractHeader.status.terminated', { defaultValue: 'Terminated' })
                  : status === 'expired'
                    ? t('contractHeader.status.expired', { defaultValue: 'Expired' })
                    : t('contractHeader.status.draft', { defaultValue: 'Draft' })}
            </Badge>
            {contract.is_template !== false && (
              <Badge variant="info">
                {t('contractHeader.badges.template', { defaultValue: 'Template' })}
              </Badge>
            )}
            {contract.is_template === false && contract.owner_client_id && (
              <Badge variant="default-muted">
                {t('contractHeader.badges.clientOwned', { defaultValue: 'Client-owned' })}
              </Badge>
            )}
          </>
        )}
        actions={actions}
      />
      <BentoTile id="contract-summary" className="mb-block">
        <div className="flex flex-col gap-head">
          <div className="flex flex-wrap items-center gap-x-block gap-y-fact">
            {stats.map(({ label, value, icon: Icon }, index) => (
              <React.Fragment key={label}>
                <span className="flex items-center gap-label text-sm text-muted-foreground">
                  <Icon className="h-4 w-4 text-muted-foreground" />
                  <span className="text-muted-foreground">{label}:</span>
                  <span className="font-medium text-foreground">{value}</span>
                </span>
                {index < stats.length - 1 && <span className="text-muted-foreground">•</span>}
              </React.Fragment>
            ))}
          </div>
          {contract.contract_description && (
            <p className="text-sm text-[rgb(var(--color-text-700))]">{contract.contract_description}</p>
          )}

          {hasSummary && summary?.poRequiredCount ? (
            <Alert variant="warning">
              <AlertDescription className="flex flex-wrap items-center gap-toolbar">
                <FileCheck className="h-4 w-4" />
                <span>
                  {t('contractHeader.po.requiredForContract', {
                    defaultValue: 'Purchase order required for this contract.',
                  })}
                </span>
                {summary.poNumbers.length > 0 && (
                  <span className="font-medium">
                    {t('contractHeader.po.prefix', { defaultValue: 'PO' })}: {summary.poNumbers.join(', ')}
                  </span>
                )}
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
      </BentoTile>
    </>
  );
};

export default ContractHeader;
