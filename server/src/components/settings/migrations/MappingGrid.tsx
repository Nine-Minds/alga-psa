'use client';

import React from 'react';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export const MappingGrid = ({
  title,
  description,
  idPrefix,
  sourceNames,
  targetOptions,
  mapping,
  onChange,
  emptyMessage,
  disabled = false,
  allowClear = false,
  preserveClears = false,
  detail,
  columnLabels,
  unassignedLabel,
  uniqueTargets = false,
}: {
  title?: string;
  description?: string;
  idPrefix: string;
  sourceNames: string[];
  targetOptions: Array<{ value: string; label: string }>;
  mapping: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  emptyMessage?: string;
  disabled?: boolean;
  allowClear?: boolean;
  preserveClears?: boolean;
  detail?: (sourceName: string) => string;
  columnLabels?: [string, string, string];
  unassignedLabel?: string;
  uniqueTargets?: boolean;
}): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const unassigned = '__unassigned__';
  const grid = columnLabels
    ? 'md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.35fr)]'
    : 'md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]';
  const assigned = uniqueTargets ? new Set(Object.values(mapping)) : null;
  return (
    <div className="space-y-2">
      {(title || description) && (
        <div>
          {title && <h5 className="text-sm font-medium text-foreground">{title}</h5>}
          {description && <p className="text-xs text-muted-foreground">{description}</p>}
        </div>
      )}
      {sourceNames.length === 0 ? (
        <p className="text-sm text-muted-foreground">{emptyMessage}</p>
      ) : (
        <div className="grid gap-2">
          {columnLabels && (
            <div className={`hidden gap-2 text-xs font-medium text-muted-foreground md:grid ${grid}`}>
              {columnLabels.map((label) => <span key={label}>{label}</span>)}
            </div>
          )}
          {sourceNames.map((sourceName, index) => {
            const value = Object.hasOwn(mapping, sourceName) ? mapping[sourceName] : '';
            const options = assigned
              ? targetOptions.filter((option) => option.value === value || !assigned.has(option.value))
              : targetOptions;
            const id = columnLabels ? `${idPrefix}-${index}` : `${idPrefix}-${index}-select`;
            return (
              <div key={sourceName} className={`grid items-center gap-2 ${grid}`}>
                <label htmlFor={id} className="truncate text-sm text-foreground" title={sourceName}>
                  {sourceName}
                  {detail && !columnLabels && <span className="block text-xs text-muted-foreground">{detail(sourceName)}</span>}
                </label>
                {columnLabels && <span className="break-words text-xs text-muted-foreground">{detail?.(sourceName)}</span>}
                <CustomSelect
                  id={id}
                  disabled={disabled}
                  options={unassignedLabel ? [{ value: unassigned, label: unassignedLabel }, ...options] : options}
                  value={value || (unassignedLabel ? unassigned : '')}
                  showPlaceholderInDropdown={!unassignedLabel}
                  placeholder={t('importExport.migration.configure.mappingPlaceholder', { defaultValue: 'Select a mapping' })}
                  allowClear={allowClear}
                  onValueChange={(selection) => {
                    const next = selection !== unassigned && selection
                      ? { ...mapping, [sourceName]: selection }
                      : preserveClears
                        ? { ...mapping, [sourceName]: '' }
                        : Object.fromEntries(Object.entries(mapping).filter(([source]) => source !== sourceName));
                    onChange(next);
                  }}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
