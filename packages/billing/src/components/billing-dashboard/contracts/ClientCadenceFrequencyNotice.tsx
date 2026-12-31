'use client';

import React, { useMemo } from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Label } from '@alga-psa/ui/components/Label';
import { Repeat } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  canonicalCadenceName,
  SUPPORTED_CONTRACT_CADENCE_FREQUENCIES,
  type ClientCadenceFrequencyIntent,
} from '@shared/billingClients/clientCadenceFrequencyRule';

/**
 * A client billing cycle as a standalone label ("Monthly", "Bi-weekly").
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
      defaultValue: canonical.charAt(0).toUpperCase() + canonical.slice(1),
    });
  };
}

/** The same cycle spelled for the middle of a sentence ("monthly", "bi-weekly"). */
export function useFormatClientBillingCycle(): (cycle: string) => string {
  const formatLabel = useFormatClientBillingCycleLabel();
  return (cycle: string) => formatLabel(cycle).toLowerCase();
}

/** The frequencies the contract's own schedule can bill, as one phrase. */
function useSupportedContractCadenceFrequencies(): string {
  const { i18n } = useTranslation('msp/contracts');
  const language = i18n?.language;
  const formatCycle = useFormatClientBillingCycle();
  return React.useMemo(() => {
    const labels = SUPPORTED_CONTRACT_CADENCE_FREQUENCIES.map((frequency) => formatCycle(frequency));
    try {
      return new Intl.ListFormat(language, { style: 'long', type: 'conjunction' }).format(labels);
    } catch {
      return labels.join(', ');
    }
    // formatCycle is a fresh closure each render; the language is what changes the output.
  }, [language]);
}

/**
 * The refusal for a line that bills on the contract's OWN schedule at a
 * frequency that schedule cannot materialize (weekly, bi-weekly): it would
 * generate no service periods at all, so the line would never invoice. Says
 * nothing about the client's cycle, which is not what such a line follows.
 */
export function useUnsupportedContractCadenceFrequencyMessage(): (billingFrequency: string) => string {
  const { t } = useTranslation('msp/contracts');
  const formatCycle = useFormatClientBillingCycle();
  const supported = useSupportedContractCadenceFrequencies();
  return (billingFrequency) =>
    t('clientCadenceFrequency.contractCadenceNotSchedulable', {
      defaultValue:
        "The contract's own schedule cannot bill {{frequency}}; it supports {{supported}} only. Choose a supported frequency for this line.",
      frequency: formatCycle(billingFrequency),
      supported,
    });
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
  const { t } = useTranslation('msp/contracts');
  const formatCycle = useFormatClientBillingCycle();
  const supported = useSupportedContractCadenceFrequencies();

  return (intent) => {
    const cycle = formatCycle(intent.clientCycle);
    const frequency = formatCycle(intent.authoredFrequency);
    return intent.status === 'unsupported'
      ? t('clientCadenceFrequency.intent.unsupported', {
          defaultValue:
            'The {{frequency}} frequency cannot be billed here: this line\'s billing cycle is {{cycle}}, and the contract\'s own schedule supports {{supported}} only. Price the line per {{cycle}} period, or change that billing cycle.',
          frequency,
          cycle,
          supported,
        })
      : t('clientCadenceFrequency.intent.choiceRequired', {
          defaultValue:
            'This line\'s billing cycle is {{cycle}}, so its rate is charged once per {{cycle}} period and the {{frequency}} frequency would be ignored. Either price the line per {{cycle}} period, or switch it to the contract\'s own schedule to bill {{frequency}}.',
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
  /** The billing cycle the lines bill on; null when it is not known yet. */
  clientBillingCycle?: string | null;
  /** That cycle is the billing profile's own, not the client's. A null cycle then means the lines have several. */
  fromBillingProfile?: boolean;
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
  fromBillingProfile = false,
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
      defaultValue: 'To bill on a different frequency, set Cadence owner above to "Contract anniversary".',
    }),
    'contract-lines-tab': t('clientCadenceFrequency.pointerContractLines', {
      defaultValue:
        'To bill on a different frequency, open the Contract lines tab, set the line to "Contract anniversary" and choose the frequency there.',
    }),
    'contract-wizard': t('clientCadenceFrequency.pointerContractWizard', {
      defaultValue:
        'To bill on a different frequency, create the contract in the contract wizard and choose "Invoice on contract anniversary".',
    }),
  }[pointerTarget];

  return (
    <div className="space-y-label" data-automation-id={automationId}>
      {withLabel ? (
        <Label className="flex items-center gap-toolbar">
          <Repeat className="h-4 w-4" />
          {t('wizardBasics.billingFrequency.label', { defaultValue: 'Billing frequency' })}
        </Label>
      ) : null}
      <p className="text-sm text-[rgb(var(--color-text-600))]">
        {/* Before a client is picked there is no cycle to name, and naming the
            schedule twice ("... the client's billing schedule (the client's
            billing schedule)") says nothing. */}
        {fromBillingProfile
          ? clientBillingCycle
            ? t('clientCadenceFrequency.followsBillingProfile', {
                defaultValue: "Lines follow their billing profile's billing cycle ({{cycle}}).",
                cycle: cycleLabel,
              })
            : t('clientCadenceFrequency.followsSeveralBillingProfiles', {
                defaultValue: 'Lines follow the billing cycles of their billing profiles, shown on each line.',
              })
          : clientBillingCycle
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
 * Why a dialog whose save needs the client's billing cycle cannot save yet.
 *
 * A line that invoices on the client's schedule is billed one client period at
 * a time, so the divergent-frequency choice has to be settled before the first
 * write — which means the cycle has to be known, and both preset dialogs keep
 * Save disabled until it is. The cycle can stay unknown for reasons the reader
 * can act on: a subject without `billing:read` gets the client row with its
 * billing columns stripped (`clientBillingProjection`), and a failed lookup
 * leaves it unread. A greyed-out button with no sentence is a dead end, so the
 * reason is said on the screen.
 */
export function useClientCadenceCycleUnavailableMessage(): string {
  const { t } = useTranslation('msp/contracts');
  return t('clientCadenceFrequency.cycleUnavailable', {
    defaultValue:
      "This client's billing schedule could not be read, so lines that follow it cannot be saved here."
      + ' Billing read access for this client is needed; ask an administrator, then reopen this dialog.',
  });
}

export function ClientCadenceCycleUnavailableNotice({
  automationId = 'client-cadence-cycle-unavailable',
}: {
  automationId?: string;
}) {
  const message = useClientCadenceCycleUnavailableMessage();
  return (
    <Alert variant="warning" data-automation-id={automationId}>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

/**
 * Why a client-cadence line cannot be saved when the contract has no client yet.
 *
 * Distinct from `ClientCadenceCycleUnavailableNotice`: there the client is known
 * and its cycle could not be READ (a permission or lookup problem an
 * administrator resolves); here no client is assigned at all, so there is no
 * schedule to follow and nothing an administrator can grant. Blaming billing
 * read access for an unassigned contract sends the reader after the wrong fix,
 * so this names the real reason and the one choice that saves today.
 */
export function useClientCadenceClientUnassignedMessage(): string {
  const { t } = useTranslation('msp/contracts');
  return t('clientCadenceFrequency.clientUnassigned', {
    defaultValue:
      "This line follows the client's billing schedule, but no client is assigned to this contract yet,"
      + ' so there is no schedule to bill on. Assign a client, or set Cadence owner to "Contract anniversary"'
      + ' to choose a billing frequency for this line.',
  });
}

export function ClientCadenceClientUnassignedNotice({
  automationId = 'client-cadence-client-unassigned',
}: {
  automationId?: string;
}) {
  const message = useClientCadenceClientUnassignedMessage();
  return (
    <Alert variant="warning" data-automation-id={automationId}>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

/**
 * Read-only replacement for the contract header's Billing Frequency select when
 * the contract has lines billing on its OWN schedule.
 *
 * `contracts.billing_frequency` is not what those lines bill: the engine reads
 * each line's `billing_frequency`, so changing the header would save a value
 * nothing acts on — a quarterly line stays quarterly, and the stat (derived from
 * the lines) would not move either. The card therefore states what the lines
 * bill and points at the place a line's frequency is actually set.
 */
export function ContractCadenceFrequencyNotice({
  billedFrequency,
  mixed = false,
  automationId = 'contract-cadence-frequency-notice',
}: {
  /** The one frequency every line bills on; null when it is not known. */
  billedFrequency?: string | null;
  /** Lines bill on more than one schedule, so no single frequency describes them. */
  mixed?: boolean;
  automationId?: string;
}) {
  const { t } = useTranslation('msp/contracts');
  const formatClientBillingCycle = useFormatClientBillingCycle();
  return (
    <div className="space-y-label" data-automation-id={automationId}>
      <Label className="flex items-center gap-toolbar">
        <Repeat className="h-4 w-4" />
        {t('wizardBasics.billingFrequency.label', { defaultValue: 'Billing frequency' })}
      </Label>
      <p className="text-sm text-[rgb(var(--color-text-600))]">
        {mixed || !billedFrequency
          ? t('clientCadenceFrequency.contractCadenceLinesMixed', {
              defaultValue: "Lines bill on their own schedules, set on each line.",
            })
          : t('clientCadenceFrequency.contractCadenceLinesBill', {
              defaultValue: "Lines bill {{frequency}} on the contract's own schedule.",
              frequency: formatClientBillingCycle(billedFrequency),
            })}
      </p>
      <p className="text-xs text-[rgb(var(--color-text-400))]">
        {t('clientCadenceFrequency.pointerContractLineFrequency', {
          defaultValue: "To change it, open the Contract lines tab and set the frequency on the line.",
        })}
      </p>
    </div>
  );
}

/**
 * The rate label for a client-cadence line: the amount is charged once per
 * period of the cycle the line bills on, whatever a line frequency might say.
 */
export function useClientCadencePeriodRateLabel(clientBillingCycle?: string | null): string {
  const { t } = useTranslation('msp/contracts');
  const formatClientBillingCycle = useFormatClientBillingCycle();
  return clientBillingCycle
    ? t('clientCadenceFrequency.perClientPeriodWithCycle', {
        defaultValue: 'per billing period ({{cycle}})',
        cycle: formatClientBillingCycle(clientBillingCycle),
      })
    : t('clientCadenceFrequency.perClientPeriod', { defaultValue: 'per billing period' });
}
