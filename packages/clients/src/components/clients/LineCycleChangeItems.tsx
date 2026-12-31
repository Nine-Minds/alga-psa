'use client';

import React from 'react';
import type { ProfileCadenceChangePreview } from '@alga-psa/shared/billingClients/billingProfileCadenceSync';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFormatYmd } from '@alga-psa/ui/lib/i18n/useFormatYmd';

const lastDayOf = (endExclusive: string) => {
  const day = new Date(`${endExclusive.slice(0, 10)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
};

/** List items stating what contract lines will charge once they bill on another cycle. */
export function LineCycleChangeItems({ change }: {
  change: Omit<ProfileCadenceChangePreview, 'exampleLinePeriodCents'>
    & Partial<Pick<ProfileCadenceChangePreview, 'exampleLinePeriodCents'>>;
}) {
  const { t } = useTranslation('msp/clients');
  const { formatNumber } = useFormatters();
  const formatYmd = useFormatYmd();
  const cycleInText = (cycle: string) =>
    t(`clientBillingSchedule.cycleOptions.${cycle}`, { defaultValue: cycle }).toLowerCase();

  return (
    <>
      <li>
        {t('clientBillingProfileSettings.cadenceImpact.lines', {
          count: change.linesAffected,
          cycle: cycleInText(change.billingCycle),
          previousCycle: cycleInText(change.previousBillingCycle),
          defaultValue: '{{count}} contract line(s) will change their billing cycle from {{previousCycle}} to {{cycle}}.',
        })}
      </li>
      {change.clientCadenceLineCount > 0 ? (
        <li>
          {t('clientBillingProfileSettings.cadenceImpact.perPeriodRates', {
            count: change.clientCadenceLineCount,
            cycle: cycleInText(change.billingCycle),
            defaultValue:
              '{{count}} of them charge a rate per period. Their rate does not scale: each will now bill its full amount every {{cycle}} period.',
          })}
          {change.exampleLinePeriodCents != null
            ? ' ' + t('clientBillingSchedule.impact.perPeriodExample', {
                amount: formatNumber(change.exampleLinePeriodCents / 100, {
                  minimumFractionDigits: 2, maximumFractionDigits: 2,
                }),
                cycle: cycleInText(change.billingCycle),
                defaultValue: 'For example, a {{amount}} line will bill {{amount}} every {{cycle}} period.',
              })
            : null}
        </li>
      ) : null}
      {change.shortFirstPeriod ? (
        <li>
          {t('clientBillingProfileSettings.cadenceImpact.shortFirstPeriod', {
            count: change.shortFirstPeriod.lineCount,
            start: formatYmd(change.shortFirstPeriod.start.slice(0, 10)),
            end: formatYmd(lastDayOf(change.shortFirstPeriod.end)),
            defaultValue:
              '{{count}} contract line(s) get a shorter first period at the full rate. The first one is {{start}} – {{end}}.',
          })}
        </li>
      ) : null}
    </>
  );
}
