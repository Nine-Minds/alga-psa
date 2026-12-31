'use client';

import { ArrowDown, ArrowUp, ChevronDown } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Popover, PopoverContent, PopoverTrigger } from '@alga-psa/ui/components/Popover';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  normalizeListColumns,
  type ListColumn,
  type ListColumnPreferences,
} from '../lib/clientListColumns';

interface ListColumnChooserProps {
  id: string;
  namespace: 'msp/clients' | 'msp/contacts';
  catalog: readonly ListColumn[];
  columns: ListColumnPreferences;
  onChange: (columns: ListColumnPreferences) => void;
}

export function ListColumnChooser({ id, namespace, catalog, columns, onChange }: ListColumnChooserProps) {
  const { t } = useTranslation('common');
  const { t: translateColumn } = useTranslation(namespace);
  const title = t('listViews.columnChooser.title', 'Columns');
  const { columnVisibility, columnOrder } = columns;
  const choices = catalog.filter(({ position }) => !position);
  const byId = new Map(choices.map((column) => [column.id, column]));
  const visible = columnOrder.flatMap((key) => {
    const column = byId.get(key);
    return column ? [column] : [];
  });
  const hidden = choices.filter(({ id: key }) => !columnVisibility[key]);

  const move = (index: number, offset: number) => {
    const order = visible.map(({ id: key }) => key);
    const [key] = order.splice(index, 1);
    order.splice(index + offset, 0, key);
    onChange(normalizeListColumns(catalog, { columnVisibility, columnOrder: order }));
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button id={id} size="sm" variant="outline" className="gap-1">
          {title}
          <ChevronDown className="h-4 w-4" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={title} className="w-64 max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-2">
        <ul>
          {[...visible, ...hidden].map((column, index) => {
            const key = column.id;
            const controlId = `${id}-${key.replaceAll('_', '-').toLowerCase()}`;
            const label = translateColumn(column.labelKey, { defaultValue: column.label });
            const shown = columnVisibility[key];
            return (
              <li key={key} className="flex min-h-8 items-center justify-between gap-toolbar">
                <Checkbox
                  id={controlId}
                  label={label}
                  checked={shown}
                  disabled={column.required}
                  onChange={(event) => onChange(normalizeListColumns(catalog, {
                    columnVisibility: { ...columnVisibility, [key]: event.target.checked },
                    columnOrder,
                  }))}
                />
                {shown && (
                  <div className="flex shrink-0">
                    <Button
                      id={`${controlId}-move-up`}
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-control w-control"
                      disabled={index === 0}
                      aria-label={t('listViews.columnChooser.moveUp', { column: label, defaultValue: 'Move {{column}} up' })}
                      onClick={() => move(index, -1)}
                    >
                      <ArrowUp className="h-4 w-4" aria-hidden="true" />
                    </Button>
                    <Button
                      id={`${controlId}-move-down`}
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-control w-control"
                      disabled={index === visible.length - 1}
                      aria-label={t('listViews.columnChooser.moveDown', { column: label, defaultValue: 'Move {{column}} down' })}
                      onClick={() => move(index, 1)}
                    >
                      <ArrowDown className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
