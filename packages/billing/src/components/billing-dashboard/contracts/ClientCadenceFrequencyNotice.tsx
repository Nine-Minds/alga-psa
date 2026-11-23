'use client';

import React from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { Repeat } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/**
 * A client billing cycle as a standalone label ("Monthly", "Bi-Weekly"). Client
 * cycles include spellings the line-frequency enum does not carry, so this reads
 * the cycle namespace the billing-cycle screens use instead of rendering a raw
 * token for a bi-weekly or semi-annual client.
 */
export function useFormatClientBillingCycleLabel(): (cycle: string) => string {
  const { t } = useTranslation('msp/billing');
  return (cycle: string) =>
    t(`billingCycles.cycles.${cycle}`, {
      defaultValue: cycle
        .split('-')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join('-'),
    });
}

/** The same cycle spelled for the middle of a sentence ("monthly", "bi-weekly"). */
export function useFormatClientBillingCycle(): (cycle: string) => string {
  const formatLabel = useFormatClientBillingCycleLabel();
  return (cycle: string) => formatLabel(cycle).toLowerCase();
}

/**
 * Where the control that DOES change the cadence lives on this screen. The
 * pointer has to name something the reader can actually reach: a screen with no
 * cadence control of its own sends them to the one that has it.
 */
export type ClientCadencePointerTarget =
  /** A cadence radio/select rendered below this notice (contract wizard). */
  | 'cadence-below'
  /** A Cadence Owner select rendered above this notice (custom line dialog). */
  | 'cadence-above'
  /** No cadence control here; the contract's lines carry it (contract detail). */
  | 'contract-lines-tab'
  /** No cadence control here at all; the full wizard has it (quick add). */
  | 'contract-wizard';

interface ClientCadenceFrequencyNoticeProps {
  /** `clients.billing_cycle` of the owning client; null when it is not known yet. */
  clientBillingCycle?: string | null;
  /** Rendered with the field Label when this replaces a Billing Frequency select. */
  withLabel?: boolean;
  /** Which control the "bill on a different frequency" pointer names. */
  pointerTarget?: ClientCadencePointerTarget;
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
  pointerTarget = 'cadence-below',
  automationId = 'client-cadence-frequency-notice',
}: ClientCadenceFrequencyNoticeProps) {
  const { t } = useTranslation('msp/contracts');
  const formatClientBillingCycle = useFormatClientBillingCycle();
  const cycleLabel = clientBillingCycle
    ? formatClientBillingCycle(clientBillingCycle)
    : t('clientCadenceFrequency.unknownCycle', { defaultValue: "the client's billing schedule" });
  const pointer = {
    'cadence-below': t('clientCadenceFrequency.pointer', {
      defaultValue: 'To bill on a different frequency, choose "Invoice on contract anniversary" below.',
    }),
    'cadence-above': t('clientCadenceFrequency.pointerCadenceAbove', {
      defaultValue: 'To bill on a different frequency, set Cadence Owner above to "Contract anniversary".',
    }),
    'contract-lines-tab': t('clientCadenceFrequency.pointerContractLines', {
      defaultValue:
        'To bill on a different frequency, open the Contract Lines tab and set the line to "Contract anniversary".',
    }),
    'contract-wizard': t('clientCadenceFrequency.pointerContractWizard', {
      defaultValue:
        'To bill on a different frequency, create the contract in the contract wizard and choose "Invoice on contract anniversary".',
    }),
  }[pointerTarget];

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
      <p className="text-xs text-[rgb(var(--color-text-400))]">{pointer}</p>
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
