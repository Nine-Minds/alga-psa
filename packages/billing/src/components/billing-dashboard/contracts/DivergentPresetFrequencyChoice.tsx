'use client';

import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type {
  ClientCadenceFrequencyIntent,
  DivergentFrequencyResolution,
} from '@shared/billingClients/clientCadenceFrequencyRule';

import {
  useClientCadenceFrequencyIntentMessage,
  useFormatClientBillingCycle,
} from './ClientCadenceFrequencyNotice';
import type { ContractLinePresetSelection } from './useContractLinePresetSelection';
import { hasBundleFixedService } from '../../../lib/fixedServiceBasis';

/** An intent that still needs the user: a choice to make, or a refusal to read. */
export type UnresolvedPresetFrequencyIntent = Extract<
  ClientCadenceFrequencyIntent,
  { status: 'choice-required' } | { status: 'unsupported' }
>;

interface DivergentPresetFrequencyChoiceProps {
  presetSelection: ContractLinePresetSelection;
  /** `clients.billing_cycle` of the contract's client; nothing renders without it. */
  clientBillingCycle?: string | null;
  currencyCode?: string;
}

function presetRate(selection: ContractLinePresetSelection, presetId: string): number | null {
  const services = selection.presetServices[presetId] ?? [];
  // The copy discards a stale bundle rate when every member is unit-priced.
  if (services.length > 0 && !hasBundleFixedService(services)) return null;
  const override = selection.buildPresetOverrides(presetId)?.base_rate;
  const rate = override !== undefined ? override : selection.presetFixedConfigs[presetId]?.base_rate;
  return rate != null && Number.isFinite(Number(rate)) ? Number(rate) : null;
}

function ratesReady(selection: ContractLinePresetSelection, presetId: string): boolean {
  // A successful load may legitimately contain no bundle rate (unit-only or
  // catalog-priced services). Only the loading state determines readiness.
  return selection.presetDetailsLoaded[presetId] === true;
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
  // The shared intent message is English by construction (it also lands in REST
  // bodies); the screen renders it from the intent's status instead.
  const intentMessage = useClientCadenceFrequencyIntentMessage();
  const formatCycle = useFormatClientBillingCycle();
  const entries = presetSelection.divergentPresetIntents(clientBillingCycle);
  if (entries.length === 0) return null;

  return (
    <div className="space-y-block" data-automation-id="divergent-preset-frequency-choice">
      {entries.map(({ preset, intent }) => {
        const presetId = preset.preset_id;
        const baseRate = presetRate(presetSelection, presetId);
        const rate = baseRate == null ? null : money(baseRate, currencyCode);
        const ready = ratesReady(presetSelection, presetId);
        if (intent.status === 'unsupported') {
          return (
            <Alert key={presetId} variant="destructive" data-automation-id={`divergent-preset-unsupported-${presetId}`}>
              <AlertDescription>
                <strong>{preset.preset_name}</strong>: {intentMessage(intent)}
              </AlertDescription>
            </Alert>
          );
        }
        return (
          <div
            key={presetId}
            className="space-y-head rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-tile"
            data-automation-id={`divergent-preset-choice-${presetId}`}
          >
            <p className="text-sm font-medium">{preset.preset_name}</p>
            <p className="text-xs text-[rgb(var(--color-text-500))]">{intentMessage(intent)}</p>
            {!ready ? <p role="status">{t('addLines.loading', {
              defaultValue: 'Loading contract line presets...',
            })}</p> : null}
            {ready && preset.contract_line_type === 'Fixed' ? (
              <p className="text-sm">{t('divergentPresetFrequency.bundleRateScope', {
                defaultValue: 'Bundle rates exclude unit-priced services. Those services are charged separately on the selected schedule.',
              })}</p>
            ) : null}
            {ready && preset.contract_line_type !== 'Fixed' ? (
              <ul className="text-sm">
                {(presetSelection.presetServices[presetId] ?? []).map((service) => (
                  <li key={service.service_id}>
                    {service.service_name}: {money(Number(presetSelection.buildPresetOverrides(presetId)?.services?.[service.service_id]?.custom_rate
                      ?? service.custom_rate ?? service.default_rate ?? 0), currencyCode)}
                    {' — '}{preset.contract_line_type === 'Hourly'
                      ? t('addLines.hourlyConfig.hourlyRate', { defaultValue: 'Hourly rate' })
                      : t('addLines.usageConfig.ratePerUnit', { defaultValue: 'Rate (per unit)' })}
                  </li>
                ))}
              </ul>
            ) : null}
            <RadioGroup
              id={`divergent-preset-resolution-${presetId}`}
              name={`divergent-preset-resolution-${presetId}`}
              value={presetSelection.divergentResolutions[presetId] ?? ''}
              disabled={!ready}
              onChange={(value) =>
                ready && presetSelection.setDivergentResolution(presetId, value as DivergentFrequencyResolution)
              }
              options={[
                {
                  value: 'contract-cadence',
                  label: rate
                    ? t('divergentPresetFrequency.contractCadenceWithRate', {
                        defaultValue: 'Bill bundle {{rate}} {{frequency}} on the contract’s own schedule',
                        rate,
                        frequency: formatCycle(intent.authoredFrequency),
                      })
                    : t('divergentPresetFrequency.contractCadence', {
                        defaultValue: 'Bill {{frequency}} on the contract’s own schedule',
                        frequency: formatCycle(intent.authoredFrequency),
                      }),
                },
                {
                  value: 'client-period',
                  label: rate
                    ? t('divergentPresetFrequency.clientPeriodWithRate', {
                        defaultValue: 'Bill bundle {{rate}} every {{cycle}} (client schedule)',
                        rate,
                        cycle: formatCycle(intent.clientCycle),
                      })
                    : t('divergentPresetFrequency.clientPeriod', {
                        defaultValue: 'Bill every {{cycle}} (client schedule)',
                        cycle: formatCycle(intent.clientCycle),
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
 * The submit that still has an unanswered (or unanswerable) divergent preset,
 * or null when every choice is made.
 *
 * Returns the INTENT rather than a sentence: the caller renders it with
 * `useClientCadenceFrequencyIntentMessage` so the blocking text is in the
 * reader's language.
 */
export function divergentPresetFrequencyBlocker(
  presetSelection: ContractLinePresetSelection,
  clientBillingCycle: string | null | undefined,
): { presetName: string; intent: UnresolvedPresetFrequencyIntent } | null {
  for (const { preset, intent } of presetSelection.divergentPresetIntents(clientBillingCycle)) {
    if (intent.status === 'unsupported'
      || !ratesReady(presetSelection, preset.preset_id)
      || !presetSelection.divergentResolutions[preset.preset_id]) {
      return { presetName: preset.preset_name, intent };
    }
  }
  return null;
}
