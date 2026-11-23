'use client';

import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { DivergentFrequencyResolution } from '@shared/billingClients/clientCadenceFrequencyRule';

import type { ContractLinePresetSelection } from './useContractLinePresetSelection';

interface DivergentPresetFrequencyChoiceProps {
  presetSelection: ContractLinePresetSelection;
  /** `clients.billing_cycle` of the contract's client; nothing renders without it. */
  clientBillingCycle?: string | null;
  currencyCode?: string;
}

/**
 * Asked BEFORE the first write.
 *
 * A preset authored "quarterly, 900.00" copied onto a monthly client under
 * client cadence would bill 900.00 every month, because the engine derives the
 * service periods from the client's cycle and ignores the line's frequency. The
 * dialogs know the preset's frequency and the client's cycle, so the choice is
 * made here rather than discovered by a server refusal that would strand a
 * contract header or half the presets.
 */
export function DivergentPresetFrequencyChoice({
  presetSelection,
  clientBillingCycle,
  currencyCode,
}: DivergentPresetFrequencyChoiceProps) {
  const { t } = useTranslation('msp/contracts');
  const { money } = useCurrencyFormat();
  const entries = presetSelection.divergentPresetIntents(clientBillingCycle);
  if (entries.length === 0) return null;

  return (
    <div className="space-y-3" data-automation-id="divergent-preset-frequency-choice">
      {entries.map(({ preset, intent }) => {
        const presetId = preset.preset_id;
        const baseRate = presetSelection.presetFixedConfigs[presetId]?.base_rate;
        const rate = baseRate == null ? null : money(Number(baseRate), currencyCode);
        if (intent.status === 'unsupported') {
          return (
            <Alert key={presetId} variant="destructive" data-automation-id={`divergent-preset-unsupported-${presetId}`}>
              <AlertDescription>
                <strong>{preset.preset_name}</strong>: {intent.message}
              </AlertDescription>
            </Alert>
          );
        }
        return (
          <div
            key={presetId}
            className="space-y-2 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-3"
            data-automation-id={`divergent-preset-choice-${presetId}`}
          >
            <p className="text-sm font-medium">{preset.preset_name}</p>
            <p className="text-xs text-[rgb(var(--color-text-500))]">{intent.message}</p>
            <RadioGroup
              id={`divergent-preset-resolution-${presetId}`}
              name={`divergent-preset-resolution-${presetId}`}
              value={presetSelection.divergentResolutions[presetId] ?? ''}
              onChange={(value) =>
                presetSelection.setDivergentResolution(presetId, value as DivergentFrequencyResolution)
              }
              options={[
                {
                  value: 'contract-cadence',
                  label: rate
                    ? t('divergentPresetFrequency.contractCadenceWithRate', {
                        defaultValue: 'Bill {{rate}} {{frequency}} on the contract’s own schedule',
                        rate,
                        frequency: intent.authoredFrequency,
                      })
                    : t('divergentPresetFrequency.contractCadence', {
                        defaultValue: 'Bill {{frequency}} on the contract’s own schedule',
                        frequency: intent.authoredFrequency,
                      }),
                },
                {
                  value: 'client-period',
                  label: rate
                    ? t('divergentPresetFrequency.clientPeriodWithRate', {
                        defaultValue: 'Bill {{rate}} every {{cycle}} (client schedule)',
                        rate,
                        cycle: intent.clientCycle,
                      })
                    : t('divergentPresetFrequency.clientPeriod', {
                        defaultValue: 'Bill every {{cycle}} (client schedule)',
                        cycle: intent.clientCycle,
                      }),
                },
              ]}
            />
          </div>
        );
      })}
    </div>
  );
}

/**
 * The blocking message for a submit that still has an unanswered (or
 * unanswerable) divergent preset, or null when every choice is made.
 */
export function divergentPresetFrequencyBlocker(
  presetSelection: ContractLinePresetSelection,
  clientBillingCycle: string | null | undefined,
): string | null {
  for (const { preset, intent } of presetSelection.divergentPresetIntents(clientBillingCycle)) {
    if (intent.status === 'unsupported') return intent.message;
    if (!presetSelection.divergentResolutions[preset.preset_id]) return intent.message;
  }
  return null;
}
