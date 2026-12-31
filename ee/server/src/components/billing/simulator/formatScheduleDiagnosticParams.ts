import { formatCurrencyFromMinorUnits } from '@alga-psa/core/formatters';

/** Localize raw diagnostic amounts and dates at the viewer boundary. */
export function formatScheduleDiagnosticParams(
  params: Record<string, string | number>,
  locale: string,
): Record<string, string | number> {
  const formatted = { ...params };
  if (typeof params.rateCents === 'number' && typeof params.currencyCode === 'string') {
    formatted.rate = formatCurrencyFromMinorUnits(params.rateCents, locale, params.currencyCode);
  }
  if (typeof params.periodStart === 'string' && typeof params.periodEnd === 'string') {
    const dates = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
    const start = new Date(`${params.periodStart.slice(0, 10)}T00:00:00Z`);
    const end = new Date(`${params.periodEnd.slice(0, 10)}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() - 1);
    formatted.period = `${dates.format(start)} – ${dates.format(end)}`;
  }
  return formatted;
}
