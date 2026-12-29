import type { CSSProperties, ReactNode } from 'react';
import { CalendarDays, ChartNoAxesColumn, CircleCheck, Clock, Columns3, ListTodo, Receipt, Ticket } from 'lucide-react';
import { Card } from '@alga-psa/ui/components/Card';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { DashboardData, Layout, Widget } from '@/lib/operationsDashboard/model';
import { WidgetContent } from './WidgetContent';
import styles from './dashboard.module.css';

const icons = { open: Ticket, closed: CircleCheck, hours: Clock, payments: Receipt, queue: ListTodo, boards: Columns3, pipeline: ChartNoAxesColumn, deals: CalendarDays };

export function widgetSize(widget: Widget) {
  return { '--width': widget.width, '--height': widget.height } as CSSProperties;
}

export function WidgetCard({ widget, children, controls }: { widget: Widget; children: ReactNode; controls?: ReactNode }) {
  const { t } = useTranslation('msp/operations');
  const Icon = icons[widget.kind];
  return (
    <Card id={`widget-${widget.kind}`} className="flex h-full flex-col gap-3 overflow-hidden p-4">
      <div className="flex items-center gap-2">
        {controls ?? <Icon aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />}
        <h2 className="text-sm font-medium">{t(`widget.${widget.kind}`)}</h2>
      </div>
      <div className="min-h-0 space-y-2 overflow-auto">{children}</div>
    </Card>
  );
}

export function WidgetGrid({ layout, data }: { layout: Layout; data: DashboardData }) {
  return (
    <div className={styles.grid}>
      {layout.widgets.map(widget => (
        <div key={widget.kind} className={styles.widget} style={widgetSize(widget)}>
          <WidgetCard widget={widget}>
            <WidgetContent kind={widget.kind} data={data} days={layout.days} />
          </WidgetCard>
        </div>
      ))}
    </div>
  );
}
