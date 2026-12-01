'use client';

import React from 'react';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Label } from '@alga-psa/ui/components/Label';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  cadenceNamesMatch,
  canonicalCadenceName,
  isSupportedContractCadenceFrequency,
  resolveClientCadenceFrequencyIntent,
  SUPPORTED_CONTRACT_CADENCE_FREQUENCIES,
} from '@shared/billingClients/clientCadenceFrequencyRule';
import {
  useClientCadenceFrequencyIntentMessage,
  useFormatClientBillingCycle,
  useFormatClientBillingCycleLabel,
} from './ClientCadenceFrequencyNotice';

/**
 * True when a line-editor draft asks for the contract's own schedule at a
 * frequency that schedule cannot materialize. The editor blocks the save on it
 * so the user resolves it here rather than committing a line with no service
 * periods (the server refuses the same combination).
 */
export function contractLineFrequencyNeedsSupportedChoice(input: {
  cadenceOwner: 'client' | 'contract';
  billingFrequency?: string | null;
}): boolean {
  return input.cadenceOwner === 'contract' && !isSupportedContractCadenceFrequency(input.billingFrequency);
}

export interface ContractLineFrequencyResolutionProps {
  lineId: string;
  /** Cadence owner as the editor currently has it. */
  cadenceOwner: 'client' | 'contract';
  /** `contract_lines.billing_frequency` as stored. */
  storedBillingFrequency?: string | null;
  /** The value the editor will save; undefined means "unchanged". */
  draftBillingFrequency?: string | null;
  clientBillingCycle?: string | null;
  /**
   * False on a line that has already been invoiced or claimed: moving it to the
   * contract's own schedule would re-shape the periods it bills, which the
   * history protection does not allow (the server refuses it too). Confirming
   * the client period stays available — under client cadence the engine never
   * reads the frequency, so it re-labels the line and moves no invoice.
   */
  allowContractCadence?: boolean;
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
 *
 * Under CONTRACT cadence the frequency is honoured by the engine, so it becomes
 * an editable select here. Without it the "set the line to Contract anniversary"
 * pointer named a path that did not exist: switching cadence kept whatever
 * frequency was stored and there was nowhere to change it.
 */
export function ContractLineFrequencyResolution({
  lineId,
  cadenceOwner,
  storedBillingFrequency,
  draftBillingFrequency,
  clientBillingCycle,
  allowContractCadence = true,
  onChange,
}: ContractLineFrequencyResolutionProps) {
  const { t } = useTranslation('msp/contracts');
  const intentMessage = useClientCadenceFrequencyIntentMessage();
  const formatCycle = useFormatClientBillingCycle();
  const formatCycleLabel = useFormatClientBillingCycleLabel();

  const resolvedDraft = draftBillingFrequency ?? storedBillingFrequency ?? null;

  if (cadenceOwner === 'contract') {
    // A billed line's ordinary terms stay locked, and its frequency is one of
    // them under contract cadence (the schedule derives its periods from it).
    if (!allowContractCadence) return null;
    const selected = canonicalCadenceName(resolvedDraft);
    // Contract cadence materializes periods only for the frequencies it
    // supports. A weekly/bi-weekly line moved here keeps that stored value, so
    // the select must not pretend to hold it: it shows nothing and the save is
    // blocked until the user picks a frequency the schedule can actually bill.
    const supported = isSupportedContractCadenceFrequency(selected);
    return (
      <div className="mt-2 space-y-2" data-automation-id={`contract-line-frequency-select-${lineId}`}>
        <Label className="text-xs uppercase tracking-wide text-muted-foreground">
          {t('contractLines.configuration.billingFrequency', { defaultValue: 'Billing frequency' })}
        </Label>
        <CustomSelect
          id={`contract-line-frequency-${lineId}`}
          value={supported && selected ? selected : ''}
          placeholder={t('clientCadenceFrequency.selectFrequencyPlaceholder', {
            defaultValue: 'Select billing frequency',
          })}
          onValueChange={(value) => onChange({ billing_frequency: value })}
          options={SUPPORTED_CONTRACT_CADENCE_FREQUENCIES.map((frequency) => ({
            value: frequency,
            label: formatCycleLabel(frequency),
          }))}
        />
        {supported ? (
          <p className="text-xs text-[rgb(var(--color-text-500))]">
            {t('clientCadenceFrequency.contractCadenceFrequencyHint', {
              defaultValue: "The line bills on the contract's own schedule at this frequency.",
            })}
          </p>
        ) : (
          <p
            className="text-xs text-[rgb(var(--color-text-700))]"
            data-automation-id={`contract-line-frequency-required-${lineId}`}
          >
            {selected
              ? t('clientCadenceFrequency.contractCadenceFrequencyUnsupported', {
                  defaultValue:
                    "The contract's own schedule cannot bill {{frequency}}. Choose a supported frequency before saving, or set Cadence Owner back to the client's schedule.",
                  frequency: formatCycle(selected),
                })
              : t('clientCadenceFrequency.contractCadenceFrequencyRequired', {
                  defaultValue: "Choose the frequency this line bills on the contract's own schedule.",
                })}
          </p>
        )}
      </div>
    );
  }

  if (!clientBillingCycle) return null;

  const intent = resolveClientCadenceFrequencyIntent({
    authoredFrequency: storedBillingFrequency,
    clientCycle: clientBillingCycle,
  });
  // Compared canonically, like the policy and the audit do: a stored
  // `semi_annually` on a `semi-annually` client names the same cadence.
  const resolvedToClientCycle = cadenceNamesMatch(resolvedDraft, clientBillingCycle);
  const unresolved = intent.status === 'ok-client-cycle' || resolvedToClientCycle ? null : intent;

  return (
    <div className="mt-2 space-y-2" data-automation-id={`contract-line-frequency-resolution-${lineId}`}>
      <Label className="text-xs uppercase tracking-wide text-muted-foreground">
        {t('contractLines.configuration.billingFrequency', { defaultValue: 'Billing frequency' })}
      </Label>
      <p className="text-sm text-[rgb(var(--color-text-800))]">
        {t('clientCadenceFrequency.billedPerClientPeriod', {
          defaultValue: 'Billed once per {{cycle}} client billing period.',
          cycle: formatCycle(clientBillingCycle),
        })}
      </p>
      {unresolved ? (
        <>
          <p className="text-xs text-[rgb(var(--color-text-500))]">{intentMessage(unresolved)}</p>
          {unresolved.status === 'unsupported' || !allowContractCadence ? (
            <p className="text-xs text-[rgb(var(--color-text-500))]">
              {t('clientCadenceFrequency.confirmOnlyOption', {
                defaultValue: 'Confirm the rate per client period to clear this flag.',
              })}
            </p>
          ) : null}
          {/* A billed line keeps the schedule it was invoiced on: say why the
              other choice is missing instead of hiding it silently. */}
          {unresolved.status === 'choice-required' && !allowContractCadence ? (
            <p
              className="text-xs text-[rgb(var(--color-text-700))]"
              data-automation-id={`contract-line-frequency-billed-lock-${lineId}`}
            >
              {t('clientCadenceFrequency.contractCadenceLockedByHistory', {
                defaultValue:
                  "This line has already been invoiced, so it cannot move to the contract's own schedule — that would change how its future periods bill.",
              })}
            </p>
          ) : null}
          <RadioGroup
            id={`contract-line-frequency-resolution-radio-${lineId}`}
            name={`contract-line-frequency-resolution-radio-${lineId}`}
            value={resolvedToClientCycle ? 'client-period' : ''}
            onChange={(value) =>
              value === 'contract-cadence'
                ? onChange({ cadence_owner: 'contract', billing_frequency: unresolved.authoredFrequency })
                : onChange({ cadence_owner: 'client', billing_frequency: clientBillingCycle })
            }
            options={[
              ...(unresolved.status === 'choice-required' && allowContractCadence
                ? [{
                    value: 'contract-cadence',
                    label: t('divergentPresetFrequency.contractCadence', {
                      defaultValue: 'Bill {{frequency}} on the contract’s own schedule',
                      frequency: formatCycle(unresolved.authoredFrequency),
                    }),
                  }]
                : []),
              {
                value: 'client-period',
                label: t('clientCadenceFrequency.confirmPerClientPeriod', {
                  defaultValue: 'Confirm the rate is per {{cycle}} client billing period',
                  cycle: formatCycle(clientBillingCycle),
                }),
              },
            ]}
          />
        </>
      ) : null}
    </div>
  );
}
