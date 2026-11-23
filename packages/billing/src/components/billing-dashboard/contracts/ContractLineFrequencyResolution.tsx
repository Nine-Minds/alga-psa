'use client';

import React from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  cadenceNamesMatch,
  resolveClientCadenceFrequencyIntent,
} from '@shared/billingClients/clientCadenceFrequencyRule';

export interface ContractLineFrequencyResolutionProps {
  lineId: string;
  /** Cadence owner as the editor currently has it. */
  cadenceOwner: 'client' | 'contract';
  /** `contract_lines.billing_frequency` as stored. */
  storedBillingFrequency?: string | null;
  /** The value the editor will save; undefined means "unchanged". */
  draftBillingFrequency?: string | null;
  clientBillingCycle?: string | null;
  onChange: (patch: { cadence_owner?: 'client' | 'contract'; billing_frequency?: string }) => void;
}

/**
 * How a contract line's billing frequency is resolved in the line editor.
 *
 * A client-cadence line bills its rate once per CLIENT billing period — the
 * engine derives the periods from the client's cycle and never reads the line's
 * frequency. So the editor states that, and a line whose stored frequency says
 * something else (the mismatch the audit flags) gets the two choices that
 * resolve it: bill on the contract's own schedule at the authored frequency
 * (only when contract cadence can schedule it), or confirm the rate per client
 * period, which stores the client's cycle.
 */
export function ContractLineFrequencyResolution({
  lineId,
  cadenceOwner,
  storedBillingFrequency,
  draftBillingFrequency,
  clientBillingCycle,
  onChange,
}: ContractLineFrequencyResolutionProps) {
  const { t } = useTranslation('msp/contracts');
  if (cadenceOwner !== 'client' || !clientBillingCycle) return null;

  const intent = resolveClientCadenceFrequencyIntent({
    authoredFrequency: storedBillingFrequency,
    clientCycle: clientBillingCycle,
  });
  const resolvedDraft = draftBillingFrequency ?? storedBillingFrequency ?? null;
  // Compared canonically, like the policy and the audit do: a stored
  // `semi_annually` on a `semi-annually` client names the same cadence.
  const resolvedToClientCycle = cadenceNamesMatch(resolvedDraft, clientBillingCycle);
  const alreadyResolved = intent.status === 'ok-client-cycle' || resolvedToClientCycle;

  return (
    <div className="mt-2 space-y-2" data-automation-id={`contract-line-frequency-resolution-${lineId}`}>
      <Label className="text-xs uppercase tracking-wide text-muted-foreground">
        {t('contractLines.configuration.billingFrequency', { defaultValue: 'Billing frequency' })}
      </Label>
      <p className="text-sm text-[rgb(var(--color-text-800))]">
        {t('clientCadenceFrequency.billedPerClientPeriod', {
          defaultValue: 'Billed once per {{cycle}} client billing period.',
          cycle: clientBillingCycle,
        })}
      </p>
      {alreadyResolved ? null : (
        <>
          <p className="text-xs text-[rgb(var(--color-text-500))]">{intent.message}</p>
          {intent.status === 'unsupported' ? (
            <p className="text-xs text-[rgb(var(--color-text-500))]">
              {t('clientCadenceFrequency.confirmOnlyOption', {
                defaultValue: 'Confirm the rate per client period to clear this flag.',
              })}
            </p>
          ) : null}
          <RadioGroup
            id={`contract-line-frequency-resolution-radio-${lineId}`}
            name={`contract-line-frequency-resolution-radio-${lineId}`}
            value={resolvedToClientCycle ? 'client-period' : ''}
            onChange={(value) =>
              value === 'contract-cadence'
                ? onChange({ cadence_owner: 'contract', billing_frequency: intent.authoredFrequency })
                : onChange({ cadence_owner: 'client', billing_frequency: clientBillingCycle })
            }
            options={[
              ...(intent.status === 'choice-required'
                ? [{
                    value: 'contract-cadence',
                    label: t('divergentPresetFrequency.contractCadence', {
                      defaultValue: 'Bill {{frequency}} on the contract’s own schedule',
                      frequency: intent.authoredFrequency,
                    }),
                  }]
                : []),
              {
                value: 'client-period',
                label: t('clientCadenceFrequency.confirmPerClientPeriod', {
                  defaultValue: 'Confirm the rate is per {{cycle}} client billing period',
                  cycle: clientBillingCycle,
                }),
              },
            ]}
          />
        </>
      )}
    </div>
  );
}
