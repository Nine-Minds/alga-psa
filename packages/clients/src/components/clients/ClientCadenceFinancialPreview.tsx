'use client';

import React from 'react';
import type { BillingCycleType } from '@alga-psa/types';
import type { ClientCadenceLineValue, RecurringPeriodValue } from '@alga-psa/shared/billingClients/clientCadencePeriodValue';
import { useCurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';

export function ClientCadenceFinancialPreview({ lines, cycleLabel }: {
  lines: ClientCadenceLineValue[];
  cycleLabel: (cycle: BillingCycleType) => string;
}) {
  const { t } = useTranslation('msp/clients');
  const { money } = useCurrencyFormat();
  const { formatNumber } = useFormatters();
  if (!lines.length) return null;

  const unavailable = t('clientBillingSchedule.financialImpact.unavailable', { defaultValue: 'Unavailable' });
  const frequencyLabel = (frequency: BillingCycleType | null) => frequency ? cycleLabel(frequency) : unavailable;
  const groups = [
    { key: 'affected', title: t('clientBillingSchedule.financialImpact.affected', { defaultValue: 'Affected client-cadence lines' }), lines: lines.filter(line => line.affected) },
    { key: 'contract', title: t('clientBillingSchedule.financialImpact.contractCadence', { defaultValue: 'Unaffected contract-cadence lines' }), lines: lines.filter(line => line.cadenceOwner === 'contract') },
    { key: 'client', title: t('clientBillingSchedule.financialImpact.clientCadenceUnchanged', { defaultValue: 'Unaffected client-cadence lines' }), lines: lines.filter(line => line.cadenceOwner === 'client' && !line.affected) },
  ];

  return (
    <div className="mt-block space-y-block">
      <p>
        {t('clientBillingSchedule.financialImpact.basis', { defaultValue: 'Each recurring charge applies once per service period. Estimates are before tax and invoice adjustments.' })}
      </p>
      {groups.filter(group => group.lines.length > 0).map(group => (
        <div className="overflow-x-auto" key={group.key}>
          <Table>
            <caption className="caption-top mb-group-label text-left font-medium">{group.title}</caption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('clientBillingSchedule.financialImpact.line', { defaultValue: 'Contract line' })}</TableHead>
                <TableHead scope="col">{t('clientBillingSchedule.financialImpact.current', { defaultValue: 'Current' })}</TableHead>
                <TableHead scope="col">{t('clientBillingSchedule.financialImpact.proposed', { defaultValue: 'Proposed' })}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {group.lines.map(line => {
                const amount = (cents: number | null) =>
                  cents !== null && line.currencyCode ? money(cents, line.currencyCode) : unavailable;
                const periodValues = (value: RecurringPeriodValue) => (
                  <>
                    <div className="font-medium">{frequencyLabel(value.frequency)}</div>
                    <div>{t('clientBillingSchedule.financialImpact.perPeriod', { amount: amount(value.periodCents), defaultValue: '{{amount}} per full period' })}</div>
                    <div>{t('clientBillingSchedule.financialImpact.perMonth', { amount: amount(value.monthlyCents), defaultValue: '{{amount}} effective per month' })}</div>
                  </>
                );
                const monthlyDelta = line.current.monthlyCents === null || line.proposed.monthlyCents === null
                  ? null
                  : line.proposed.monthlyCents - line.current.monthlyCents;
                return (
                  <TableRow key={`${line.lineId}:${line.assignmentId ?? ''}`}>
                    <TableCell className="align-top">
                      <div className="font-medium">{line.lineName || t('clientBillingSchedule.financialImpact.unnamedLine', { defaultValue: 'Unnamed line' })}</div>
                      <div>{line.contractName}</div>
                      {line.prepaidBlock && (
                        <div>
                          {t('clientBillingSchedule.financialImpact.block', {
                            hours: formatNumber(line.prepaidBlock.blockMinutes / 60),
                            defaultValue: '{{hours}} hours per service period',
                          })}
                        </div>
                      )}
                      {line.prepaidBlock && line.prepaidBlock.rolloverPeriods > 0
                        && line.current.frequency !== line.proposed.frequency && (
                        <div>
                          {t('clientBillingSchedule.financialImpact.rollover', {
                            count: line.prepaidBlock.rolloverPeriods,
                            from: frequencyLabel(line.current.frequency),
                            to: frequencyLabel(line.proposed.frequency),
                            defaultValue_one: 'Unused hours carry forward for {{count}} more service period. That period changes from {{from}} to {{to}}.',
                            defaultValue: 'Unused hours carry forward for {{count}} more service periods. Those periods change from {{from}} to {{to}}.',
                          })}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="align-top">{periodValues(line.current)}</TableCell>
                    <TableCell className="align-top">
                      {periodValues(line.proposed)}
                      {monthlyDelta !== null && monthlyDelta !== 0 && (
                        <div className="font-medium">
                          {monthlyDelta < 0
                            ? t('clientBillingSchedule.financialImpact.decrease', { amount: amount(-monthlyDelta), defaultValue: '{{amount}} less per month' })
                            : t('clientBillingSchedule.financialImpact.increase', { amount: amount(monthlyDelta), defaultValue: '{{amount}} more per month' })}
                        </div>
                      )}
                      {line.transitions.map(period => (
                        <div key={`${period.start}:${period.end}`}>
                          {t('clientBillingSchedule.financialImpact.transition', {
                            start: period.start.slice(0, 10),
                            end: period.end.slice(0, 10),
                            amount: amount(period.periodCents),
                            defaultValue: 'Partial period ({{start}} to {{end}}, end excluded) · {{amount}}',
                          })}
                        </div>
                      ))}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ))}
    </div>
  );
}
