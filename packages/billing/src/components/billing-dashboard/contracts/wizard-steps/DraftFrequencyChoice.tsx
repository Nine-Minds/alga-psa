'use client';

import React from 'react';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { DivergentFrequencyResolution } from '@shared/billingClients/clientCadenceFrequencyRule';

import { useFormatClientBillingCycle } from '../ClientCadenceFrequencyNotice';
import type { DraftClientCadenceFrequencyDivergence } from './draftLineFrequency';

interface DraftFrequencyChoiceProps {
  divergence: DraftClientCadenceFrequencyDivergence;
  clientName?: string | null;
  onResolve: (resolution: DivergentFrequencyResolution) => void;
}

/**
 * The two ways out of a resumed draft whose line frequencies are not the
 * client's billing cycle: bill the authored rate once per client period, or
 * keep the authored frequency by moving the contract onto its own schedule.
 *
 * Answering the question rewrites the wizard state, so the prompt disappears as
 * soon as it is answered — there is no separate stored answer to carry.
 */
export function DraftFrequencyChoice({ divergence, clientName, onResolve }: DraftFrequencyChoiceProps) {
  const { t, i18n } = useTranslation('msp/contracts');
  const formatCadence = useFormatClientBillingCycle();
  const language = i18n?.language;

  const frequencies = React.useMemo(() => {
    const labels = divergence.authoredFrequencies.map((frequency) => formatCadence(frequency));
    try {
      return new Intl.ListFormat(language, { style: 'long', type: 'conjunction' }).format(labels);
    } catch {
      return labels.join(', ');
    }
    // formatCadence is a fresh closure each render; the language is what changes the output.
  }, [divergence.authoredFrequencies, language]);
  const cycle = formatCadence(divergence.clientCycle);

  return (
    <div
      className="space-y-head rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-tile"
      data-automation-id="contract-basics-draft-frequency-choice"
    >
      <p className="text-xs text-[rgb(var(--color-text-500))]">
        {t('clientCadenceFrequency.draftFrequencyPrompt', {
          defaultValue:
            'This draft was saved with {{frequency}} lines, but for {{client}} these lines now bill {{cycle}}. Choose what these lines bill before finishing.',
          frequency: frequencies,
          client:
            clientName
            || t('clientCadenceFrequency.draftClientFallback', { defaultValue: 'this client' }),
          cycle,
        })}
      </p>
      <RadioGroup
        id="contract-basics-draft-frequency-resolution"
        name="contract-basics-draft-frequency-resolution"
        value=""
        onChange={(value) => onResolve(value as DivergentFrequencyResolution)}
        options={[
          {
            value: 'client-period',
            label: t('clientCadenceFrequency.draftFollowClientSchedule', {
              defaultValue: "Bill every {{cycle}} on the client's billing schedule",
              cycle,
            }),
          },
          // Weekly and bi-weekly lines have no contract-cadence option: the
          // contract's own schedule cannot bill them.
          ...(divergence.contractCadenceSupported
            ? [{
                value: 'contract-cadence',
                label: t('clientCadenceFrequency.draftKeepOwnFrequency', {
                  defaultValue: "Keep {{frequency}} billing on the contract's own schedule",
                  frequency: frequencies,
                }),
              }]
            : []),
        ]}
      />
    </div>
  );
}
