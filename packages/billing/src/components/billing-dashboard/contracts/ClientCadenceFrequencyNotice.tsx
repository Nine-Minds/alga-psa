'use client';

import React from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { Repeat } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  canonicalCadenceName,
  SUPPORTED_CONTRACT_CADENCE_FREQUENCIES,
  type ClientCadenceFrequencyIntent,
} from '@shared/billingClients/clientCadenceFrequencyRule';

/**
 * A client billing cycle as a standalone label ("Monthly", "Bi-Weekly").
 *
 * Reads `features/billing`, which every screen that shows a cadence already
 * loads (contracts, clients, client portal) and which carries one translated
 * label per cadence — including the `bi-weekly` and `semi-annually` spellings a
 * client cycle can take. A namespace the screen does not load, or a key that
 * exists in only one namespace, renders the English `defaultValue`, which is how
 * German ended up showing "(Monthly)".
 */
export function useFormatClientBillingCycleLabel(): (cycle: string) => string {
  const { t } = useTranslation('features/billing');
  return (cycle: string) => {
    const canonical = canonicalCadenceName(cycle) ?? cycle;
    return t(`enums.billingFrequency.${canonical}`, {
      defaultValue: canonical
        .split('-')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join('-'),
    });
  };
}

/** The same cycle spelled for the middle of a sentence ("monthly", "bi-weekly"). */
export function useFormatClientBillingCycle(): (cycle: string) => string {
  const formatLabel = useFormatClientBillingCycleLabel();
  return (cycle: string) => formatLabel(cycle).toLowerCase();
}

/**
 * The prompt for a divergent-frequency intent, in the reader's language.
 *
 * `ClientCadenceFrequencyIntent.message` is built in `shared/` for server
 * refusals (REST bodies, action errors) and is English by construction. A screen
 * must not print it: it translates from the intent's STATUS and formats both
 * cadence names through the same label helper, so a German reader never sees
 * "monthly" or "quarterly" embedded in a translated sentence.
 */
export function useClientCadenceFrequencyIntentMessage(): (
  intent: Pick<
    Extract<ClientCadenceFrequencyIntent, { status: 'choice-required' } | { status: 'unsupported' }>,
    'status' | 'authoredFrequency' | 'clientCycle'
  >,
) => string {
  const { t, i18n } = useTranslation('msp/contracts');
  const language = i18n?.language;
  const formatCycle = useFormatClientBillingCycle();
  const supported = React.useMemo(() => {
    const labels = SUPPORTED_CONTRACT_CADENCE_FREQUENCIES.map((frequency) => formatCycle(frequency));
    try {
      return new Intl.ListFormat(language, { style: 'long', type: 'conjunction' }).format(labels);
    } catch {
      return labels.join(', ');
    }
    // formatCycle is a fresh closure each render; the language is what changes the output.
  }, [language]);

  return (intent) => {
    const cycle = formatCycle(intent.clientCycle);
    const frequency = formatCycle(intent.authoredFrequency);
    return intent.status === 'unsupported'
      ? t('clientCadenceFrequency.intent.unsupported', {
          defaultValue:
            'A {{frequency}} frequency cannot be billed here: the client\'s billing schedule is {{cycle}}, and the contract\'s own schedule supports {{supported}} only. Price the line per {{cycle}} period, or change the client\'s billing schedule.',
          frequency,
          cycle,
          supported,
        })
      : t('clientCadenceFrequency.intent.choiceRequired', {
          defaultValue:
            'This line invoices on the client billing schedule ({{cycle}}), so its rate is charged once per {{cycle}} period and a {{frequency}} frequency would be ignored. Either price the line per {{cycle}} period, or switch it to the contract\'s own schedule to bill {{frequency}}.',
          frequency,
          cycle,
        });
  };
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
        'To bill on a different frequency, open the Contract Lines tab, set the line to "Contract anniversary" and choose the frequency there.',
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
        {/* Before a client is picked there is no cycle to name, and naming the
            schedule twice ("... the client's billing schedule (the client's
            billing schedule)") says nothing. */}
        {clientBillingCycle
          ? t('clientCadenceFrequency.followsClientSchedule', {
              defaultValue: "Lines follow the client's billing schedule ({{cycle}}).",
              cycle: cycleLabel,
            })
          : t('clientCadenceFrequency.followsClientScheduleUnknownCycle', {
              defaultValue: "Lines follow the client's billing schedule.",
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
