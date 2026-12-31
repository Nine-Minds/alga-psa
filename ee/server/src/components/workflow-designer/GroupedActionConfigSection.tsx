'use client';

import React from 'react';

import { Badge } from '@alga-psa/ui/components/Badge';
import { Card } from '@alga-psa/ui/components/Card';
import type { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { WorkflowDesignerCatalogRecord } from '@alga-psa/workflows/runtime';

const TILE_KIND_LABEL_DEFAULTS: Record<WorkflowDesignerCatalogRecord['tileKind'], string> = {
  'core-object': 'Core',
  transform: 'Transform',
  app: 'App',
  ai: 'AI',
};

type ActionLabelTranslator = (action: WorkflowDesignerCatalogRecord['actions'][number]) => string;

export const buildGroupedActionSelectOptions = (
  record: WorkflowDesignerCatalogRecord,
  translateActionLabel?: ActionLabelTranslator,
): SelectOption[] =>
  record.actions.map((action) => ({
    value: action.id,
    label: translateActionLabel ? translateActionLabel(action) : action.label,
  }));

export const GroupedActionConfigSection: React.FC<{
  stepId: string;
  record: WorkflowDesignerCatalogRecord;
  selectedActionId?: string;
  selectedActionDescription?: string;
  onActionChange: (actionId?: string) => void;
  disabled?: boolean;
}> = ({
  stepId,
  record,
  selectedActionId,
  selectedActionDescription,
  onActionChange,
  disabled = false,
}) => {
  const { t } = useTranslation('msp/workflows');
  const translatedGroupLabel = t(`designer.palette.groups.${record.groupKey}.label`, { defaultValue: record.label });
  const translatedGroupDescription = record.description
    ? t(`designer.palette.groups.${record.groupKey}.description`, { defaultValue: record.description })
    : undefined;
  const actionOptions = buildGroupedActionSelectOptions(record, (action) =>
    t(`designer.actions.${action.id}.label`, { defaultValue: action.label })
  );
  const helperText = selectedActionDescription?.trim() || translatedGroupDescription?.trim();
  const tileKindLabel = t(`groupedAction.tileKind.${record.tileKind}`, {
    defaultValue: TILE_KIND_LABEL_DEFAULTS[record.tileKind],
  });

  return (
    <div className="space-y-field rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-tile">
      {record.available === false && (
        <Card
          id={`workflow-step-group-disconnected-${stepId}`}
          className="border border-amber-300 bg-amber-50 p-tile"
          role="status"
        >
          <div className="text-xs font-semibold text-amber-900">
            {t('groupedAction.disconnected.title', {
              defaultValue: '{{group}} is not connected',
              group: translatedGroupLabel,
            })}
          </div>
          <div className="mt-title text-xs text-amber-900">
            {t('groupedAction.disconnected.message', {
              defaultValue:
                'Steps using its actions will fail at run time until the integration is reconnected under Settings > Integrations.',
            })}
          </div>
        </Card>
      )}
      <div className="space-y-fact">
        <div className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-500))]">
          {t('groupedAction.groupHeading', { defaultValue: 'Group' })}
        </div>
        <div className="flex items-center gap-toolbar">
          <div
            id={`workflow-step-group-label-${stepId}`}
            className="text-sm font-semibold text-[rgb(var(--color-text-900))]"
          >
            {translatedGroupLabel}
          </div>
          <Badge variant="secondary">{tileKindLabel}</Badge>
        </div>
        {helperText && (
          <p
            id={`workflow-step-action-description-${stepId}`}
            className="text-xs text-[rgb(var(--color-text-600))]"
          >
            {helperText}
          </p>
        )}
      </div>

      <CustomSelect
        id={`workflow-step-action-select-${stepId}`}
        label={t('groupedAction.actionLabel', { defaultValue: 'Action' })}
        placeholder={t('groupedAction.actionPlaceholder', {
          defaultValue: 'Select a {{group}} action',
          group: translatedGroupLabel,
        })}
        options={actionOptions}
        value={selectedActionId ?? ''}
        onValueChange={(value) => onActionChange(value || undefined)}
        disabled={disabled}
        allowClear
      />

      {!selectedActionId && (
        <Card
          id={`workflow-step-action-required-${stepId}`}
          className="border border-destructive/30 bg-destructive/10 p-tile"
        >
          <div className="text-xs font-semibold text-destructive">
            {t('groupedAction.required.title', { defaultValue: 'Action required' })}
          </div>
          <div className="mt-title text-xs text-destructive">
            {t('groupedAction.required.message', {
              defaultValue: 'Select a {{group}} action before configuring inputs or publishing this workflow.',
              group: translatedGroupLabel,
            })}
          </div>
        </Card>
      )}
    </div>
  );
};
