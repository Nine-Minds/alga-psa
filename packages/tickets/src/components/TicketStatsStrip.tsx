'use client';

import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { TicketStat, TicketStats } from '@alga-psa/types';
import { TICKET_STAT_KEYS } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import { Button } from '@alga-psa/ui/components/Button';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

const COLLAPSED_KEY = 'alga.tickets.stats.collapsed';
const labels: Record<TicketStat, string> = {
  open: 'Open',
  unassigned: 'Unassigned',
  slaAtRisk: 'SLA at risk',
  slaBreached: 'SLA breached',
  awaitingCustomer: 'Awaiting customer',
};

export function TicketStatsStrip({ stats, active, allowSla, loading, onSelect }: {
  stats?: TicketStats;
  active?: TicketStat;
  allowSla: boolean;
  loading: boolean;
  onSelect: (key: TicketStat | undefined) => void;
}) {
  const { t } = useTranslation('features/tickets');
  const { formatNumber } = useFormatters();
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try { setCollapsed(window.localStorage.getItem(COLLAPSED_KEY) === 'true'); } catch { /* Storage is optional. */ }
  }, []);

  return (
    <section aria-labelledby="ticket-stats-toggle" className="mb-block rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-tile-x py-list-row">
      <div className="flex flex-wrap items-center gap-toolbar">
        <Button
          id="ticket-stats-toggle"
          variant="ghost"
          size="sm"
          aria-controls="ticket-stats-counts"
          aria-expanded={!collapsed}
          onClick={() => {
            setCollapsed(!collapsed);
            try { window.localStorage.setItem(COLLAPSED_KEY, String(!collapsed)); } catch { /* Storage is optional. */ }
          }}
        >
          {t('dashboard.stats.title', 'Ticket stats')}
          <ChevronDown aria-hidden="true" className={`ml-label h-4 w-4 ${collapsed ? '-rotate-90' : ''}`} />
        </Button>
        {active && (
          <Button id="ticket-stats-clear" variant="outline" size="sm" onClick={() => onSelect(undefined)}>
            {t('dashboard.stats.clear', 'Clear {{filter}} filter', {
              filter: t(`dashboard.stats.${active}`, labels[active]),
            })}
          </Button>
        )}
      </div>
      <div id="ticket-stats-counts" hidden={collapsed}>
        {stats ? (
          <div className="flex flex-wrap gap-toolbar pb-fact pt-head">
            {TICKET_STAT_KEYS.filter(key => allowSla || (key !== 'slaAtRisk' && key !== 'slaBreached')).map(key => (
              <Button
                key={key}
                id={`ticket-stats-${key.replace(/[A-Z]/g, character => `-${character.toLowerCase()}`)}`}
                variant={active === key ? 'default' : 'outline'}
                size="sm"
                aria-pressed={active === key}
                disabled={loading}
                onClick={() => onSelect(active === key ? undefined : key)}
              >
                {t(`dashboard.stats.${key}`, labels[key])}
                <span className="ml-toolbar font-semibold tabular-nums">{formatNumber(stats.counts[key])}</span>
              </Button>
            ))}
          </div>
        ) : (
          <p className="px-toolbar py-fact text-sm text-[rgb(var(--color-text-600))]">
            {loading ? t('dashboard.stats.loading', 'Loading ticket counts…') : t('dashboard.stats.unavailable', 'Ticket counts are unavailable for this view.')}
          </p>
        )}
      </div>
    </section>
  );
}
