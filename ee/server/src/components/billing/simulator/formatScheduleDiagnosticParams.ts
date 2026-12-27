import { formatCurrencyFromMinorUnits } from '@alga-psa/core/formatters';

/** Localize raw schedule amounts and dates at the viewer boundary. */
export function formatScheduleDiagnosticParams(
  params: Record<string, string | number>,
  locale: string,
): Record<string, string | number> {
  if (typeof params.rateCents !== 'number' || typeof params.currencyCode !== 'string'
    || typeof params.periodStart !== 'string' || typeof params.periodEnd !== 'string') return params;
  const dates = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const start = new Date(`${params.periodStart.slice(0, 10)}T00:00:00Z`);
  const end = new Date(`${params.periodEnd.slice(0, 10)}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() - 1);
  return {
    ...params,
    rate: formatCurrencyFromMinorUnits(params.rateCents, locale, params.currencyCode),
    period: `${dates.format(start)} – ${dates.format(end)}`,
  };
}
