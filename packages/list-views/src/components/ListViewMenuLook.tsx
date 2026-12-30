'use client';

import React from 'react';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import ViewDensityControl, { type ViewDensityControlProps } from '@alga-psa/ui/components/ViewDensityControl';
import ViewSwitcher, { type ViewSwitcherOption } from '@alga-psa/ui/components/ViewSwitcher';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ListColumnsController } from '../hooks/useListColumns';
import { MENU_SURFACE, MENU_MUTED, MENU_ROW } from './listViewMenuClasses';
import { ListViewColumns } from './ListViewColumns';
import { ListViewMenuHeading } from './ListViewMenuHeading';

export interface ListViewLook {
  /** The columns people can choose from, from `useListColumns`. */
  columns?: ListColumnsController;
  /** Row spacing. With a `label` it is another size in the same steps, such as the width of board columns. */
  density?: Pick<ViewDensityControlProps, 'value' | 'onChange' | 'step' | 'decreaseTitle' | 'increaseTitle'> & { label?: string };
  /** A choice of a few, such as the scale of a timeline. Stands where density stands. */
  scale?: { label: string; value: string; onChange: (value: string) => void; options: ViewSwitcherOption<string>[] };
  /** Whatever else about the look is on or off. The id is added to the id of the menu. */
  display?: { id: string; label: string; hint?: string; checked: boolean; onChange: (checked: boolean) => void }[];
}

/** The look half of `ListViewMenu`: columns, density and what is on or off. */
export function ListViewMenuLook({ id, columns, density, scale, display = [] }: ListViewLook & { id: string }) {
  const { t } = useTranslation('common');
  const densityLabelId = `${id}-density-label`;
  const displayTitle = t('listViews.display.title', 'Display');

  const headingControl = (density || scale) && (
    <div className="flex flex-wrap items-center gap-x-3">
      {density && (
        <div role="group" aria-labelledby={densityLabelId} className="flex flex-wrap items-center gap-1.5">
          <span id={densityLabelId} className={`text-xs ${MENU_MUTED}`}>{density.label ?? t('listViews.density', 'Density')}</span>
          <ViewDensityControl
            idPrefix={`${id}-density`}
            value={density.value}
            onChange={density.onChange}
            step={density.step}
            decreaseTitle={density.decreaseTitle}
            increaseTitle={density.increaseTitle}
          />
        </div>
      )}
      {scale && (
        <div className="flex items-center gap-1.5">
          <span aria-hidden className={`text-xs ${MENU_MUTED}`}>{scale.label}</span>
          <ViewSwitcher size="sm" aria-label={scale.label} currentView={scale.value} onChange={scale.onChange} options={scale.options} />
        </div>
      )}
    </div>
  );

  return (
    <>
      <div className={`sticky top-0 z-20 ${MENU_SURFACE}`}>
        <ListViewMenuHeading end={headingControl}>
          {columns ? t('listViews.columns.title', 'Columns') : displayTitle}
        </ListViewMenuHeading>
      </div>
      {columns && <ListViewColumns id={id} columns={columns} />}
      {columns && display.length > 0 && <ListViewMenuHeading>{displayTitle}</ListViewMenuHeading>}
      {display.length > 0 && (
        <ul className="px-1 pb-1" data-automation-id={`${id}-display`}>
          {display.map((option) => {
            const optionId = `${id}-${option.id}`;
            const hintId = `${optionId}-hint`;
            return (
              <li key={option.id} className={MENU_ROW}>
                <div className="min-w-0 flex-1 px-1 py-1">
                  <Checkbox
                    id={optionId}
                    label={option.label}
                    checked={option.checked}
                    aria-describedby={option.hint ? hintId : undefined}
                    onChange={(event) => option.onChange(event.target.checked)}
                    skipRegistration
                  />
                  {option.hint && <p id={hintId} className={`pl-6 text-xs ${MENU_MUTED}`}>{option.hint}</p>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
