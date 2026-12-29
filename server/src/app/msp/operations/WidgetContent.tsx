import Link from 'next/link';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Progress } from '@alga-psa/ui/components/Progress';
import type { DashboardData, Period, WidgetKind } from '@/lib/operationsDashboard/model';

const stages = ['identified', 'qualified', 'assessment', 'proposed', 'verbal'];
const metric = 'text-3xl font-semibold tracking-tight tabular-nums';
const caption = 'text-xs text-muted-foreground';

function Breakdown({ rows }: { rows: Array<{ label: string; count: number }> }) {
  const max = Math.max(1, ...rows.map(row => row.count));
  return (
    <ul className="space-y-3">
      {rows.map(({ label, count }, index) => (
        <li key={index}>
          <div className="mb-1 flex items-center justify-between gap-2 text-sm">
            <span className="truncate" title={label}>{label}</span>
            <span className="font-medium tabular-nums">{count}</span>
          </div>
          <Progress size="sm" value={100 * count / max} aria-label={label} aria-valuetext={String(count)} />
        </li>
      ))}
    </ul>
  );
}

export function WidgetContent({ kind, data, days }: { kind: WidgetKind; data: DashboardData; days: Period }) {
  const { t, i18n } = useTranslation('msp/operations');
  const locale = i18n.language;
  const period = days === 1 ? t('lastDay') : t('lastDays', { days });
  const empty = <p className={caption}>{t('empty')}</p>;
  switch (kind) {
    case 'open':
      return data.open && <>
        <p className={metric}>{data.open.count.toLocaleString(locale)}</p>
        <div className={caption}>{t('overdue', { total: data.open.overdue })} · {t('unassigned', { total: data.open.unassigned })}</div>
      </>;
    case 'closed':
      return <><p className={metric}>{data.closed?.toLocaleString(locale)}</p><p className={caption}>{period}</p></>;
    case 'hours':
      return <><p className={metric}>{data.hours?.toLocaleString(locale, { maximumFractionDigits: 2 })}</p><p className={caption}>{period}</p></>;
    case 'payments':
      return <>
        {data.payments?.length ? data.payments.map(({ currency, cents }) => (
          <p className="break-words text-2xl font-semibold tabular-nums" key={currency}>
            {(cents / 100).toLocaleString(locale, { style: 'currency', currency, currencyDisplay: 'code' })}
          </p>
        )) : empty}
        <p className={caption}>{period}</p>
      </>;
    case 'queue':
      return data.queue?.length ? (
        <ul className="divide-y divide-border">
          {data.queue.map(ticket => (
            <li key={ticket.id} className="flex items-center gap-3 py-2 text-sm">
              <Link prefetch={false} href={`/msp/tickets/${ticket.id}`} className="min-w-0 flex-1 truncate hover:underline" title={ticket.title}>
                <span className="mr-2 text-muted-foreground">{ticket.number}</span>{ticket.title}
              </Link>
              {ticket.due && <time className={ticket.overdue ? 'text-xs font-medium text-destructive' : caption} dateTime={ticket.due}>
                {ticket.overdue && t('late') + ' '}
                {new Date(ticket.due).toLocaleDateString(locale, { month: 'short', day: 'numeric' })}
              </time>}
            </li>
          ))}
        </ul>
      ) : empty;
    case 'boards':
      return data.boards?.length
        ? <Breakdown rows={data.boards.map(row => ({ label: row.name ?? t('noBoard'), count: row.count }))} />
        : empty;
    case 'deals':
      return data.deals?.length ? (
        <ul className="divide-y divide-border">
          {data.deals.map(deal => (
            <li key={deal.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <Link prefetch={false} href={`/msp/opportunities/${deal.id}`} className="min-w-24 flex-1 truncate hover:underline" title={deal.title}>
                {deal.title}
              </Link>
              <span className={caption}>{t(`stage.${deal.stage}`)}</span>
              <time dateTime={deal.close} className="text-xs tabular-nums">
                {new Date(deal.close).toLocaleDateString(locale, { timeZone: 'UTC' })}
              </time>
            </li>
          ))}
        </ul>
      ) : empty;
    case 'pipeline':
      return data.pipeline?.length
        ? <Breakdown rows={stages.map(stage => ({
            label: t(`stage.${stage}`), count: data.pipeline?.find(row => row.stage === stage)?.count ?? 0,
          }))} />
        : empty;
  }
}
