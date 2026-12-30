'use client';

import React from 'react';
import { ArrowDown, ArrowUp, Columns3, ListFilter } from 'lucide-react';
import { useTranslation } from '../lib/i18n/client';
import { Button } from './Button';
import { Checkbox } from './Checkbox';
import { Popover, PopoverContent, PopoverTrigger } from './Popover';
import type { BoundListFilter } from './ListFilters';

/** Reuse the list controller's value and reset logic without maintaining a second filter model. */
export function TableColumnFilter({ bound, columnId }: { bound: BoundListFilter; columnId: string }) {
  const { t } = useTranslation('common');
  const { filter, active, clear, value, onChange, values, resetCount } = bound;
  const id = `${bound.id}-header-${columnId}`;
  const label = t('dataTable.filterColumn', { defaultValue: 'Filter {{name}}', name: filter.name });
  return (
    <div className="ml-auto shrink-0" onClick={event => event.stopPropagation()}>
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" id={`${id}-trigger`} aria-label={label} title={label}
            className={`flex h-6 w-6 items-center justify-center rounded hover:bg-primary-100 hover:text-primary-700 ${active ? 'bg-primary-100 text-primary-700' : 'text-[rgb(var(--color-text-500))]'}`}>
            <ListFilter className="h-4 w-4" aria-hidden />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" aria-label={label} className="w-64 space-y-2 p-3">
          <div className="flex items-center justify-between text-sm font-medium">
            {filter.name}
            {active && <button type="button" className="text-xs text-primary-600 hover:underline" onClick={clear}>
              {t('actions.clear', { defaultValue: 'Clear' })}
            </button>}
          </div>
          {filter.render({ id, name: filter.name, value, onChange, values, resetCount, inline: true })}
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** The caller supplies just the configurable columns, keeping fixed controls outside this order. */
export function TableColumnChooser<K extends string>({ id, columns, visible, onChange, onReset }: {
  id: string;
  columns: readonly { key: K; label: string }[];
  visible: readonly K[];
  onChange: (keys: K[]) => void;
  onReset: () => void;
}) {
  const { t } = useTranslation('common');
  const title = t('listViews.columnChooser.title', { defaultValue: 'Columns' });
  const labels = new Map(columns.map(({ key, label }) => [key, label]));
  const keys = [...visible, ...columns.map(c => c.key).filter(key => !visible.includes(key))];
  const move = (from: number, to: number) => {
    const next = [...visible];
    [next[from], next[to]] = [next[to], next[from]];
    onChange(next);
  };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button id={`${id}-chooser-button`} variant="outline" className="gap-2">
          <Columns3 className="h-4 w-4" />{title}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={title} className="w-72 p-2">
        <div className="flex items-center justify-between px-2 py-2 text-sm font-medium">
          {title} ({visible.length})
          <button type="button" className="text-xs text-primary-600 hover:underline" onClick={onReset}>
            {t('actions.reset', { defaultValue: 'Reset' })}
          </button>
        </div>
        <div className="max-h-[min(60vh,26rem)] overflow-y-auto">
          {keys.map((key, index) => {
            const checked = index < visible.length;
            const name = labels.get(key);
            return (
              <div key={key} id={`${id}-toggle-${key}`} className="flex min-h-9 items-center gap-1 rounded px-2 hover:bg-[rgb(var(--color-table-row-alt))]">
                <Checkbox id={`${id}-checkbox-${key}`} label={name} containerClassName="flex-1"
                  checked={checked} disabled={checked && visible.length === 1}
                  onChange={() => onChange(checked ? visible.filter(k => k !== key) : [...visible, key])} />
                {checked && <>
                  <button type="button" className="rounded p-1 disabled:opacity-25" disabled={index === 0}
                    aria-label={t('listViews.columnChooser.moveUp', { defaultValue: 'Move {{column}} up', column: name })}
                    onClick={() => move(index, index - 1)}><ArrowUp className="h-4 w-4" /></button>
                  <button type="button" className="rounded p-1 disabled:opacity-25" disabled={index === visible.length - 1}
                    aria-label={t('listViews.columnChooser.moveDown', { defaultValue: 'Move {{column}} down', column: name })}
                    onClick={() => move(index, index + 1)}><ArrowDown className="h-4 w-4" /></button>
                </>}
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
