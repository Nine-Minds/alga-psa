'use client';

import React from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { InventoryDashboardData } from '../../actions/inventoryDashboardActions';
import { TileLink, count, useCurrencyFormat } from './shared';

interface FooterStripProps {
  footer: InventoryDashboardData['footer'];
  /** Whether the viewer may open the Inventory Value report; its page is a 404 to anyone else. */
  canOpenValueReport?: boolean;
}

type MoneyBucket = NonNullable<InventoryDashboardData['footer']['value_by_currency']>[number];

function Divider() {
  return <span className="hidden h-5 w-px flex-shrink-0 bg-[rgb(var(--color-border-200))] md:block" />;
}

function formatMoneyBuckets(
  buckets: MoneyBucket[] | undefined,
  fallbackAmount: number,
  money: ReturnType<typeof useCurrencyFormat>['money'],
  absolute = false,
): string {
  const rows = buckets && buckets.length > 0 ? buckets : [{ amount: fallbackAmount, currency_code: undefined }];
  return rows
    .map((row) => money(absolute ? Math.abs(row.amount) : row.amount, row.currency_code))
    .join(' + ');
}

function Stat({
  label,
  value,
  detail,
}: {
  label: string;
  value: React.ReactNode;
  detail?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-toolbar text-xs text-[rgb(var(--color-text-500))]">
      <span className="font-semibold uppercase tracking-wider text-[10px] text-[rgb(var(--color-text-400))]">{label}</span>
      <span className="tabular-nums font-medium text-[rgb(var(--color-text-800))]">{value}</span>
      {detail ? <span className="text-[rgb(var(--color-text-500))]">{detail}</span> : null}
    </div>
  );
}

export function FooterStrip({ footer, canOpenValueReport = false }: FooterStripProps) {
  const { t } = useTranslation('features/inventory');
  const { money } = useCurrencyFormat();
  // Stock value is withheld from client-restricted viewers.
  const { value, value_by_currency, wow_delta, wow_delta_by_currency } = footer;
  const stockValue =
    value != null && value_by_currency != null && wow_delta != null && wow_delta_by_currency != null
      ? { value, value_by_currency, wow_delta, wow_delta_by_currency }
      : null;
  const deltaPositive = stockValue
    ? stockValue.wow_delta_by_currency.length === 1
      ? stockValue.wow_delta_by_currency[0].amount >= 0
      : stockValue.wow_delta >= 0
    : false;
  return (
    <section
      id="inventory-dashboard-health-footer"
      className="flex flex-col gap-toolbar rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-tile-x py-tile-y md:flex-row md:flex-wrap md:items-center"
    >
      {stockValue ? (
        <>
          <Stat
            label={t('dashboard.footer.title', 'Inventory health')}
            value={formatMoneyBuckets(stockValue.value_by_currency, stockValue.value, money)}
            detail={
              <span
                className={
                  deltaPositive
                    ? 'inline-flex items-center gap-toolbar font-semibold text-green-600 dark:text-green-400'
                    : 'inline-flex items-center gap-toolbar font-semibold text-red-600 dark:text-red-400'
                }
              >
                {deltaPositive ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />}
                {formatMoneyBuckets(stockValue.wow_delta_by_currency, stockValue.wow_delta, money, true)}{' '}
                {t('dashboard.footer.weekAbbrev', 'wk')}
              </span>
            }
          />
          <Divider />
        </>
      ) : null}
      <Stat
        label={t('dashboard.footer.onHand', 'On-hand units')}
        value={count(footer.on_hand_units)}
        detail={t('dashboard.footer.serialized', '{{count}} serialized', { count: footer.serialized_units })}
      />
      {footer.dead_stock ? (
        <>
          <Divider />
          <Stat
            label={t('dashboard.footer.deadStock', 'Dead stock')}
            value={formatMoneyBuckets(footer.dead_stock.amount_by_currency, footer.dead_stock.amount, money)}
            detail={
              <span className="font-semibold text-amber-700 dark:text-amber-300">
                {t('dashboard.footer.deadStockDetail', '{{location}} · 90d', {
                  location: footer.dead_stock.location_name ?? t('dashboard.footer.locationFallback', 'Location'),
                })}
              </span>
            }
          />
        </>
      ) : null}
      <Divider />
      <Stat
        label={t('dashboard.footer.thisWeek', 'This week')}
        value={t('dashboard.footer.weekActivity', '{{received}} received · {{deployed}} deployed · {{transfers}} transfers · {{rmas}} RMAs', {
          received: count(footer.week.received),
          deployed: count(footer.week.deployed),
          transfers: count(footer.week.transfers),
          rmas: count(footer.week.rmas),
        })}
      />
      {canOpenValueReport ? (
        <div className="md:ml-auto">
          <TileLink id="inventory-dashboard-valuation-report-link" href="/msp/inventory/value">
            {t('dashboard.footer.valuationReport', 'Valuation report')}
          </TileLink>
        </div>
      ) : null}
    </section>
  );
}
