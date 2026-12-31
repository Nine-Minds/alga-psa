'use client';

import React, { useMemo } from 'react';
import { buildAssetTypeOptions, useAssetTypeRegistry } from '@alga-psa/assets/components/shared/useAssetTypeOptions';
import type { RecurringAssetTypePickerProps } from '@alga-psa/tickets/components/recurring/RecurringTicketsFeatureContext';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/**
 * The asset types a recurring ticket's rule may be scoped to, named exactly as every other asset
 * screen names them: the tenant's asset-type registry, built-ins under their shipped translations and
 * custom types under the name their tenant gave them. The tickets package cannot import assets, so the
 * schedule editor renders this through the recurring cross-feature seam.
 *
 * A registered type with no device yet is still offered — a schedule is written before the fleet
 * arrives as often as after.
 */
export function RecurringAssetTypePicker({ id, value, onChange, disabled }: RecurringAssetTypePickerProps): React.ReactNode {
  const { t } = useTranslation('msp/assets');
  const registryEntries = useAssetTypeRegistry(true);
  const options = useMemo(
    () => buildAssetTypeOptions(registryEntries, t, { includeUnknown: true }),
    [registryEntries, t],
  );

  return (
    <div id={id} className="flex flex-wrap gap-toolbar">
      {options.map((option) => (
        <Checkbox
          key={option.value}
          id={`${id}-${option.value}`}
          checked={value.includes(option.value)}
          disabled={disabled}
          label={option.label}
          onChange={(event) => onChange(event.target.checked
            ? [...value, option.value]
            : value.filter((selected) => selected !== option.value))}
        />
      ))}
    </div>
  );
}

export default RecurringAssetTypePicker;
