'use client';

import React from 'react';
import {
  ASSET_AGENT_STATUSES,
  ASSET_ANTIVIRUS_STATUSES,
} from '@alga-psa/shared/lib/assets/assetConditionsSchema';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { RecurringAssetRule } from '../../lib/recurring/definitionInput';

/** The numeric conditions, with the bounds the shared schema validates against. */
const NUMERIC_CONDITIONS = [
  { key: 'pending_patches_at_least', labelKey: 'pendingPatches', label: 'Pending patches, at least', min: 1, max: 100000, initial: 1 },
  { key: 'not_seen_for_days', labelKey: 'notSeenForDays', label: 'Not seen by the RMM for more than (days)', min: 1, max: 3650, initial: 14 },
  { key: 'last_reboot_older_than_days', labelKey: 'lastRebootOlderThanDays', label: 'Last reboot older than (days)', min: 1, max: 3650, initial: 30 },
  { key: 'warranty_ends_within_days', labelKey: 'warrantyEndsWithinDays', label: 'Warranty ends within (days)', min: 0, max: 3650, initial: 90 },
  { key: 'disk_utilization_at_least_percent', labelKey: 'diskUtilization', label: 'Disk use, at least (%)', min: 1, max: 100, initial: 90 },
] as const satisfies ReadonlyArray<{
  key: keyof RecurringAssetRule;
  labelKey: string;
  label: string;
  min: number;
  max: number;
  initial: number;
}>;

export interface AssetRuleBuilderProps {
  idPrefix: string;
  /** Null when the schedule links only the fixed per-client asset lists. */
  value: RecurringAssetRule | null;
  disabled?: boolean;
  /** Asset type slugs in use in this tenant, from the rule preview. */
  assetTypeOptions: string[];
  onChange: (rule: RecurringAssetRule | null) => void;
}

/**
 * The asset rule of a recurring ticket schedule: a fixed set of validated conditions, all of which
 * must hold. Not free-form — each row is one condition of the shared asset-condition schema, so what
 * the editor can build is exactly what the generator (and `assets.find`) can answer.
 */
export function AssetRuleBuilder({ idPrefix, value, disabled, assetTypeOptions, onChange }: AssetRuleBuilderProps) {
  const { t } = useTranslation('features/tickets');
  // Agent statuses and asset type names are the asset pack's own vocabulary; a second copy of it here
  // would be a second thing to keep translated. A custom type the pack does not name shows its slug.
  const { t: tAssets } = useTranslation('msp/assets');
  const rule = value ?? {};

  const patch = (changes: Partial<RecurringAssetRule>) => onChange({ ...rule, ...changes });
  const clear = (key: keyof RecurringAssetRule) => {
    const { [key]: _removed, ...rest } = rule;
    onChange(rest);
  };

  const row = (key: string, label: string, enabled: boolean, onToggle: (enabled: boolean) => void, body: React.ReactNode) => (
    <div key={key} className="space-y-2 rounded-md border border-[rgb(var(--color-border-200))] p-3">
      <Checkbox
        id={`${idPrefix}-${key}`}
        checked={enabled}
        disabled={disabled}
        label={label}
        onChange={(event) => onToggle(event.target.checked)}
      />
      {enabled && body}
    </div>
  );

  return (
    <div id={idPrefix} className="space-y-3">
      <p className="text-sm text-[rgb(var(--color-text-500))]">
        {t('recurring.assetRule.allMustHold', 'Every condition you turn on must hold for a device to be linked. A device that reports nothing for a condition never matches it.')}
      </p>

      {NUMERIC_CONDITIONS.map((condition) => row(
        condition.key,
        t(`recurring.assetRule.conditions.${condition.labelKey}`, condition.label),
        rule[condition.key] !== undefined,
        (enabled) => (enabled ? patch({ [condition.key]: condition.initial } as Partial<RecurringAssetRule>) : clear(condition.key)),
        <Input
          id={`${idPrefix}-${condition.key}-value`}
          type="number"
          min={condition.min}
          max={condition.max}
          className="max-w-[12rem]"
          value={String(rule[condition.key] ?? condition.initial)}
          disabled={disabled}
          onChange={(event) => patch({
            [condition.key]: Number.parseInt(event.target.value || String(condition.initial), 10),
          } as Partial<RecurringAssetRule>)}
        />
      ))}

      {row(
        'has_failed_patches',
        t('recurring.assetRule.conditions.failedPatches', 'Failed patches'),
        rule.has_failed_patches !== undefined,
        (enabled) => (enabled ? patch({ has_failed_patches: true }) : clear('has_failed_patches')),
        <CustomSelect
          id={`${idPrefix}-has-failed-patches-value`}
          value={rule.has_failed_patches ? 'true' : 'false'}
          disabled={disabled}
          onValueChange={(selected) => patch({ has_failed_patches: selected === 'true' })}
          options={[
            { value: 'true', label: t('recurring.assetRule.failedPatches.some', 'Reports failed patches') },
            { value: 'false', label: t('recurring.assetRule.failedPatches.none', 'Reports zero failed patches') },
          ]}
        />
      )}

      {row(
        'agent_status',
        t('recurring.assetRule.conditions.agentStatus', 'RMM agent status'),
        rule.agent_status !== undefined,
        (enabled) => (enabled ? patch({ agent_status: 'offline' }) : clear('agent_status')),
        <CustomSelect
          id={`${idPrefix}-agent-status-value`}
          value={rule.agent_status ?? 'offline'}
          disabled={disabled}
          onValueChange={(selected) => patch({ agent_status: selected as RecurringAssetRule['agent_status'] })}
          options={ASSET_AGENT_STATUSES.map((status) => ({
            value: status,
            label: tAssets(`enums.rmmAgentStatus.${status}`, status),
          }))}
        />
      )}

      {row(
        'antivirus_status',
        t('recurring.assetRule.conditions.antivirusStatus', 'Antivirus status is'),
        rule.antivirus_status !== undefined,
        (enabled) => (enabled ? patch({ antivirus_status: 'at_risk' }) : clear('antivirus_status')),
        <div className="space-y-1">
          <Input
            id={`${idPrefix}-antivirus-status-value`}
            className="max-w-[16rem]"
            value={rule.antivirus_status ?? ''}
            disabled={disabled}
            onChange={(event) => patch({ antivirus_status: event.target.value })}
          />
          <p className="text-xs text-[rgb(var(--color-text-500))]">
            {t('recurring.assetRule.antivirusHelp', 'Matched without regard to case. AlgaPSA stores {{known}}, but a provider that reports its own word is stored as it arrived.', {
              known: ASSET_ANTIVIRUS_STATUSES.join(', '),
            })}
          </p>
        </div>
      )}

      {assetTypeOptions.length > 0 && row(
        'asset_types',
        t('recurring.assetRule.conditions.assetTypes', 'Only these asset types'),
        rule.asset_types !== undefined,
        (enabled) => (enabled ? patch({ asset_types: [] }) : clear('asset_types')),
        <div className="flex flex-wrap gap-3">
          {assetTypeOptions.map((slug) => (
            <Checkbox
              key={slug}
              id={`${idPrefix}-asset-type-${slug}`}
              checked={rule.asset_types?.includes(slug) ?? false}
              disabled={disabled}
              label={tAssets(`assetDashboardClient.types.${slug}`, slug)}
              onChange={(event) => patch({
                asset_types: event.target.checked
                  ? [...(rule.asset_types ?? []), slug]
                  : (rule.asset_types ?? []).filter((selected) => selected !== slug),
              })}
            />
          ))}
        </div>
      )}

      {row(
        'rmm_managed',
        t('recurring.assetRule.conditions.rmmManaged', 'Only devices with an RMM agent'),
        rule.rmm_managed !== undefined,
        (enabled) => (enabled ? patch({ rmm_managed: true }) : clear('rmm_managed')),
        <CustomSelect
          id={`${idPrefix}-rmm-managed-value`}
          value={rule.rmm_managed ? 'true' : 'false'}
          disabled={disabled}
          onValueChange={(selected) => patch({ rmm_managed: selected === 'true' })}
          options={[
            { value: 'true', label: t('recurring.assetRule.rmmManaged.managed', 'RMM-managed devices only') },
            { value: 'false', label: t('recurring.assetRule.rmmManaged.unmanaged', 'Devices without an RMM agent only') },
          ]}
        />
      )}
    </div>
  );
}

export default AssetRuleBuilder;
