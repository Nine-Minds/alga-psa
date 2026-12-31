'use client';

import React from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { HolderPicker, type HolderPickerValue } from './HolderPicker';

export interface AssetHolderFieldProps {
  id: string;
  value: HolderPickerValue;
  onChange: (next: HolderPickerValue) => void;
  /** Client the asset belongs to (empty until chosen). */
  clientId: string;
  ownership?: 'client' | 'msp';
  /** The asset being edited; it can never hold itself, so it is left out of the asset picker. */
  excludeAssetId?: string | null;
  valueLabel?: string | null;
  valueClientId?: string | null;
  disabled?: boolean;
}

/**
 * S37 / F024: the "Held by" field of the full asset form and quick-add (flag `asset-checkout`).
 * It only collects a holder; the form saves it through the checkout engine (`applyAssetHolder`).
 */
export function AssetHolderField({
  id,
  value,
  onChange,
  clientId,
  ownership = 'client',
  excludeAssetId,
  valueLabel,
  valueClientId,
  disabled = false,
}: AssetHolderFieldProps) {
  const { t } = useTranslation('msp/assets');
  const heading = t('assetForm.fields.heldBy', { defaultValue: 'Held by' });

  return (
    <div id={id} className="space-y-toolbar">
      <HolderPicker
        id={id}
        value={value}
        onChange={onChange}
        clientId={clientId}
        ownership={ownership}
        excludeAssetId={excludeAssetId}
        kindHeading={heading}
        showInternal={ownership === 'msp'}
        valueLabel={valueLabel}
        valueClientId={valueClientId}
        disabled={disabled}
      />
      <div className="flex items-start justify-between gap-toolbar">
        <p className="text-sm text-[rgb(var(--color-text-600))]">
          {t('assetForm.help.heldBy', {
            defaultValue: 'Saving checks the asset out to this holder. Clear it to check the asset in.',
          })}
        </p>
        {value.id ? (
          <Button
            id={`${id}-clear`}
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => onChange({ kind: value.kind, id: '' })}
          >
            {t('assetForm.actions.clearHolder', { defaultValue: 'Clear holder' })}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
