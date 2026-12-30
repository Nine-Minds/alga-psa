'use client';

import React, { useLayoutEffect, useRef, useState } from 'react';
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { restrictToVerticalAxis } from '@dnd-kit/modifiers';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical, Lock } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ListColumn } from '@alga-psa/types';
import type { ListColumnsController } from '../hooks/useListColumns';
import { moveListColumn, setListColumnShown, splitListColumns } from '../lib/listColumns';
import { MENU_SURFACE, MENU_MUTED, MENU_ROW } from './listViewMenuClasses';
import { ListViewMenuHeading } from './ListViewMenuHeading';

/** `DndContext` speaks English by itself. The list has its own live line and a label on every handle. */
const SILENT_DRAG = {
  screenReaderInstructions: { draggable: '' },
  announcements: {
    onDragStart: () => undefined,
    onDragOver: () => undefined,
    onDragEnd: () => undefined,
    onDragCancel: () => undefined,
  },
};

interface ColumnRowProps {
  /** Id of the checkbox. The handle adds `-move`. */
  id: string;
  column: ListColumn;
  label: string;
  canMove: boolean;
  onToggle: () => void;
  onStep: (offset: -1 | 1) => void;
}

/** The name in the checkbox label, after the column's colour if it has one. */
function columnName({ color }: ListColumn, label: string) {
  if (!color) return label;
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />
      {label}
    </span>
  );
}

function ShownColumnRow({ id, column, label, canMove, onToggle, onStep }: ColumnRowProps) {
  const { t } = useTranslation('common');
  const { setNodeRef, setActivatorNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id: column.id,
    disabled: column.required || !canMove,
  });
  const moveLabel = t('listViews.columns.move', {
    defaultValue: 'Move {{column}}: drag, or use the up and down arrow keys',
    column: label,
  });
  return (
    <li
      ref={setNodeRef}
      data-column-id={column.id}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`${MENU_ROW} ${isDragging ? `relative z-10 shadow-md ${MENU_SURFACE}` : ''}`}
    >
      {column.required ? (
        <span className="flex w-7 shrink-0 justify-center">
          <Lock className={`h-3.5 w-3.5 ${MENU_MUTED}`} aria-hidden />
        </span>
      ) : canMove && (
        <Button
          ref={setActivatorNodeRef}
          id={`${id}-move`}
          type="button"
          variant="icon"
          size="xs"
          className="w-7 shrink-0 cursor-grab touch-none"
          title={moveLabel}
          aria-label={moveLabel}
          {...listeners}
          onKeyDown={(event: React.KeyboardEvent) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            onStep(event.key === 'ArrowUp' ? -1 : 1);
          }}
        >
          <GripVertical className="h-3.5 w-3.5" aria-hidden />
        </Button>
      )}
      <div className="min-w-0 flex-1">
        <Checkbox id={id} label={columnName(column, label)} checked disabled={column.required} onChange={onToggle} skipRegistration />
      </div>
      {column.required && (
        <span className={`shrink-0 pr-2 text-xs ${MENU_MUTED}`}>
          {t('listViews.columns.alwaysShown', 'Always shown')}
        </span>
      )}
    </li>
  );
}

/** The columns part of `ListViewMenu`: shown columns in table order, hidden ones below. */
export function ListViewColumns({ id, columns }: { id: string; columns: ListColumnsController }) {
  const { catalog, value, onChange } = columns;
  const { t } = useTranslation('common');
  const { t: translateColumn } = useTranslation(catalog.namespace);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const [announcement, setAnnouncement] = useState('');
  const focusNext = useRef<{ id: string; preventScroll?: boolean } | null>(null);
  const { shown, hidden } = splitListColumns(catalog.columns, value);
  const movable = shown.filter(({ required }) => !required);

  // A column that moves is another place in the document, where the browser drops its focus.
  useLayoutEffect(() => {
    if (!focusNext.current) return;
    document.getElementById(focusNext.current.id)?.focus({ preventScroll: focusNext.current.preventScroll });
    focusNext.current = null;
  });

  const canMove = !catalog.fixedOrder;
  // Without a handle the checkboxes stand under the heading.
  const listClass = canMove ? 'px-1' : 'px-2';
  const labelOf = ({ labelKey, label }: ListColumn) => (labelKey ? String(translateColumn(labelKey, { defaultValue: label })) : label);
  const idOf = (column: ListColumn) => `${id}-column-${column.id.replaceAll('_', '-').toLowerCase()}`;

  const toggle = (column: ListColumn, isShown: boolean) => {
    focusNext.current = { id: idOf(column), preventScroll: true };
    onChange(setListColumnShown(catalog.columns, value, column.id, isShown));
  };

  const moveTo = (column: ListColumn, to: number) => {
    if (to < 0 || to >= movable.length) return;
    focusNext.current = { id: `${idOf(column)}-move` };
    onChange(moveListColumn(catalog.columns, value, column.id, to));
    setAnnouncement(t('listViews.columns.moved', {
      defaultValue: '{{column}}, position {{position}} of {{total}}',
      column: labelOf(column),
      position: to + 1,
      total: movable.length,
    }));
  };

  return (
    <>
      <DndContext
        id={`${id}-columns`}
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis]}
        accessibility={SILENT_DRAG}
        onDragEnd={({ active, over }) => {
          const column = movable.find((candidate) => candidate.id === active.id);
          if (column && over) moveTo(column, movable.findIndex((candidate) => candidate.id === over.id));
        }}
      >
        <SortableContext items={movable.map((column) => column.id)} strategy={verticalListSortingStrategy}>
          <ul className={listClass} data-automation-id={`${id}-columns-shown`}>
            {shown.map((column) => (
              <ShownColumnRow
                key={column.id}
                id={idOf(column)}
                column={column}
                label={labelOf(column)}
                canMove={canMove}
                onToggle={() => toggle(column, false)}
                onStep={(offset) => moveTo(column, movable.indexOf(column) + offset)}
              />
            ))}
          </ul>
        </SortableContext>
      </DndContext>
      {hidden.length > 0 && (
        <>
          <ListViewMenuHeading>{t('listViews.columns.hidden', 'Hidden')}</ListViewMenuHeading>
          <ul className={`${listClass} pb-1`} data-automation-id={`${id}-columns-hidden`}>
            {hidden.map((column) => (
              <li key={column.id} data-column-id={column.id} className={MENU_ROW}>
                {canMove && <span className="w-7 shrink-0" />}
                <Checkbox
                  id={idOf(column)}
                  label={columnName(column, labelOf(column))}
                  checked={false}
                  onChange={() => toggle(column, true)}
                  skipRegistration
                />
              </li>
            ))}
          </ul>
        </>
      )}
      <span className="sr-only" aria-live="polite">{announcement}</span>
    </>
  );
}
