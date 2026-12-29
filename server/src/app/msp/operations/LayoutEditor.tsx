import { useRef, type PointerEvent } from 'react';
import {
  closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors,
} from '@dnd-kit/core';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ChevronDown, GripVertical, MoveDiagonal2, Plus, X } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@alga-psa/ui/components/DropdownMenu';
import { Input } from '@alga-psa/ui/components/Input';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { makeWidget, periods, type DashboardData, type Layout, type Period, type ViewInput, type Widget, type WidgetKind } from '@/lib/operationsDashboard/model';
import { WidgetCard, widgetSize } from './WidgetGrid';
import { WidgetContent } from './WidgetContent';
import styles from './dashboard.module.css';

function ResizeHandle({ widget, resize }: { widget: Widget; resize: (widget: Widget) => void }) {
  const { t } = useTranslation('msp/operations');
  const start = useRef<{ x: number; y: number; widget: Widget; column: number; row: number } | null>(null);
  function begin(event: PointerEvent<HTMLButtonElement>) {
    const grid = event.currentTarget.closest('[data-layout-grid]');
    if (!grid || event.button !== 0) return;
    const style = getComputedStyle(grid);
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = {
      x: event.clientX, y: event.clientY, widget,
      column: parseFloat(style.gridTemplateColumns) + parseFloat(style.columnGap),
      row: parseFloat(style.gridAutoRows) + parseFloat(style.rowGap),
    };
  }
  function adjust(initial: Widget, dx: number, dy: number) {
    const width = Math.max(1, Math.min(4, initial.width + dx));
    const height = Math.max(1, Math.min(3, initial.height + dy));
    if (width !== widget.width || height !== widget.height) resize({ ...widget, width, height });
  }
  const label = t('resize', { name: t(`widget.${widget.kind}`), width: widget.width, height: widget.height });
  return (
    <Button id={`resize-${widget.kind}`} variant="ghost" size="xs" aria-label={label} title={label}
      className="absolute bottom-1 right-1 touch-none cursor-nwse-resize gap-1 bg-card text-xs"
      onPointerDown={begin}
      onLostPointerCapture={() => { start.current = null; }}
      onPointerMove={event => {
        const from = start.current;
        if (from) adjust(from.widget, Math.round((event.clientX - from.x) / from.column), Math.round((event.clientY - from.y) / from.row));
      }}
      onKeyDown={event => {
        const deltas: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
        const delta = deltas[event.key];
        if (!delta) return;
        event.preventDefault();
        adjust(widget, ...delta);
      }}>
      {widget.width} × {widget.height} <MoveDiagonal2 className="h-3 w-3" />
    </Button>
  );
}

function EditableWidget({ widget, remove, resize, data, days }: {
  widget: Widget; remove: () => void; resize: (widget: Widget) => void; data?: DashboardData; days: Period;
}) {
  const { t } = useTranslation('msp/operations');
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, isDragging, isOver } = useSortable({ id: widget.kind });
  const name = t(`widget.${widget.kind}`);
  return (
    <div ref={setNodeRef} className={`${styles.widget} relative rounded-lg ${isOver ? 'ring-2 ring-primary' : ''} ${isDragging ? 'z-10 opacity-80' : ''}`}
      style={{ ...widgetSize(widget), transform: isDragging ? CSS.Translate.toString(transform) : undefined }}>
      <WidgetCard widget={widget} controls={<>
        <Button id={`move-${widget.kind}`} ref={setActivatorNodeRef} size="xs" variant="ghost" className="touch-none cursor-grab"
          {...attributes} {...listeners} aria-label={t('move', { name })}><GripVertical className="h-4 w-4" /></Button>
        <Button id={`remove-${widget.kind}`} className="order-last ml-auto" variant="ghost" size="xs" onClick={remove}
          aria-label={t('remove', { name })}><X className="h-4 w-4" /></Button>
      </>}>
        {data?.[widget.kind] !== undefined ? <WidgetContent kind={widget.kind} data={data} days={days} />
          : <p className="text-sm text-muted-foreground">{t('onSave')}</p>}
      </WidgetCard>
      <ResizeHandle widget={widget} resize={resize} />
    </div>
  );
}

export default function LayoutEditor({ draft, onChange, available, preview }: {
  draft: ViewInput; onChange: (view: ViewInput) => void; available: WidgetKind[]; preview?: DashboardData;
}) {
  const { t } = useTranslation('msp/operations');
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const { widgets, days, myTickets } = draft.layout;
  const ids = widgets.map(widget => widget.kind);
  const remaining = available.filter(kind => !ids.includes(kind));
  const change = (next: Partial<Layout>) => onChange({ ...draft, layout: { ...draft.layout, ...next } });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-4">
        <Input id="dashboard-name" label={t('name')} maxLength={80} required value={draft.name}
          onChange={e => onChange({ ...draft, name: e.target.value })} />
        <CustomSelect id="dashboard-period" label={t('period')} value={String(days)}
          options={periods.map(value => ({ value: String(value), label: value === 1 ? t('lastDay') : t('lastDays', { days: value }) }))}
          onValueChange={value => change({ days: Number(value) as Period })} />
        <Checkbox id="dashboard-mine" label={t('mine')} checked={myTickets} onChange={e => change({ myTickets: e.target.checked })} />
        <Checkbox id="dashboard-shared" label={t('share')} checked={draft.shared} onChange={e => onChange({ ...draft, shared: e.target.checked })} />
      </div>
      {draft.shared && <p className="text-sm text-muted-foreground">{t('sharing')}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{t('instructions')}</p>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button id="dashboard-add" variant="outline" size="sm" disabled={!remaining.length}>
              <Plus className="mr-1 h-4 w-4" />{t('add')}<ChevronDown className="ml-1 h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {remaining.map(kind => <DropdownMenuItem key={kind} onSelect={() => change({ widgets: [...widgets, makeWidget(kind)] })}>
              {t(`widget.${kind}`)}
            </DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={({ active, over }) => {
        if (over && active.id !== over.id) change({ widgets: arrayMove(widgets, ids.indexOf(active.id as WidgetKind), ids.indexOf(over.id as WidgetKind)) });
      }}>
        <SortableContext items={ids}>
          <div className={styles.grid} data-layout-grid>
            {widgets.map(widget => <EditableWidget key={widget.kind} widget={widget} days={days} data={preview}
              remove={() => change({ widgets: widgets.filter(w => w !== widget) })}
              resize={next => change({ widgets: widgets.map(w => w === widget ? next : w) })} />)}
          </div>
        </SortableContext>
      </DndContext>
    </div>
  );
}
