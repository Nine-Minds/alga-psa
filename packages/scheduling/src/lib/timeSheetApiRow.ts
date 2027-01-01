/**
 * Normalize a DATE column value to YYYY-MM-DD.
 * pg has no DATE (1082) parser, so the driver builds a Date at *server-local* midnight; local getters reverse that.
 * If a 1082 parser returning strings is ever added, the string branch handles it.
 */
// LEVERAGE: friction pg-date-parsing — DATE columns arrive as local-midnight Dates, so every reader re-derives the
// calendar date by hand. A global 1082 type parser would remove this (and the same bug in the TimePeriod model).
export function formatDbDate(value: string | Date): string {
  if (value instanceof Date) {
    const y = String(value.getFullYear()).padStart(4, '0');
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}

/**
 * Shape a time_sheets row (plus the joins list()/getById() add) for the API.
 * pg hands back numeric aggregates as strings and DATE columns as Date objects.
 */
export function toApiTimeSheetRow(row: any): any {
  if (!row) return row;
  const out = { ...row };
  // The legacy column can still exist for rolling upgrades. Details attach history separately.
  delete out.notes;
  if ('period_start' in out && out.period_start != null) out.period_start = formatDbDate(out.period_start);
  if ('period_end' in out && out.period_end != null) out.period_end = formatDbDate(out.period_end);
  for (const key of ['total_hours', 'billable_hours', 'entry_count'] as const) {
    if (key in out) out[key] = out[key] == null ? 0 : Number(out[key]);
  }
  return out;
}
