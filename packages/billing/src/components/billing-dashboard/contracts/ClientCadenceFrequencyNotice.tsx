'use client';

import React from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { Repeat } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/**
 * A client billing cycle spelled for a sentence ("monthly", "bi-weekly"). Client
 * cycles include spellings the line-frequency enum does not carry, so this reads
 * the cycle namespace the billing-cycle screens use.
 */
export function useFormatClientBillingCycle(): (cycle: string) => string {
  const { t } = useTranslation('msp/billing');
  return (cycle: string) =>
    t(`billingCycles.cycles.${cycle}`, {
      defaultValue: cycle
        .split('-')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join('-'),
    }).toLowerCase();
}

interface ClientCadenceFrequencyNoticeProps {
  /** `clients.billing_cycle` of the owning client; null when it is not known yet. */
  clientBillingCycle?: string | null;
  /** Rendered with the field Label when this replaces a Billing Frequency select. */
  withLabel?: boolean;
  automationId?: string;
}

/**
 * Read-only replacement for a Billing Frequency control when the line invoices
 * on the client's billing schedule.
 *
 * The engine derives those service periods from the client's billing cycle and
 * never reads the line's own frequency, so offering one here would be offering
 * a value that gets ignored. The copy names the cycle and points at the control
 * that DOES let you bill on another frequency — the contract's own schedule —
 * so the pointer sits next to the thing that performs it.
 */
export function ClientCadenceFrequencyNotice({
  clientBillingCycle,
  withLabel = true,
  automationId = 'client-cadence-frequency-notice',
}: ClientCadenceFrequencyNoticeProps) {
  const { t } = useTranslation('msp/contracts');
  const formatClientBillingCycle = useFormatClientBillingCycle();
  const cycleLabel = clientBillingCycle
    ? formatClientBillingCycle(clientBillingCycle)
    : t('clientCadenceFrequency.unknownCycle', { defaultValue: "the client's billing schedule" });

  return (
    <div className="space-y-2" data-automation-id={automationId}>
      {withLabel ? (
        <Label className="flex items-center gap-2">
          <Repeat className="h-4 w-4" />
          {t('wizardBasics.billingFrequency.label', { defaultValue: 'Billing Frequency' })}
        </Label>
      ) : null}
      <p className="text-sm text-[rgb(var(--color-text-600))]">
        {t('clientCadenceFrequency.followsClientSchedule', {
          defaultValue: "Lines follow the client's billing schedule ({{cycle}}).",
          cycle: cycleLabel,
        })}
      </p>
      <p className="text-xs text-[rgb(var(--color-text-400))]">
        {t('clientCadenceFrequency.pointer', {
          defaultValue:
            "To bill on a different frequency, choose \"Invoice on contract anniversary\" below.",
        })}
      </p>
    </div>
  );
}

/**
 * The rate label for a client-cadence line: the amount is charged once per
 * CLIENT billing period, whatever a line frequency might say.
 */
export function useClientCadencePeriodRateLabel(clientBillingCycle?: string | null): string {
  const { t } = useTranslation('msp/contracts');
  const formatClientBillingCycle = useFormatClientBillingCycle();
  return clientBillingCycle
    ? t('clientCadenceFrequency.perClientPeriodWithCycle', {
        defaultValue: 'per client billing period ({{cycle}})',
        cycle: formatClientBillingCycle(clientBillingCycle),
      })
    : t('clientCadenceFrequency.perClientPeriod', { defaultValue: 'per client billing period' });
}
