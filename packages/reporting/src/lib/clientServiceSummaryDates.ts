/** Convert an instant into the report's calendar day before locale formatting.
 * Date-only project deadlines must continue to use the calendar formatter.
 */
export function formatServiceSummaryInstant(
  instant: string,
  timeZone: string,
  formatCalendarDay: (day: string) => string,
): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(instant));
  const part = (name: string) => parts.find((p) => p.type === name)!.value;
  return formatCalendarDay(`${part('year')}-${part('month')}-${part('day')}`);
}

/** Allowance boundaries are ledger days, including for open-ended hour blocks. */
export function formatAllowancePeriod(
  { periodStart, periodEnd }: { periodStart: string | null; periodEnd: string | null },
  formatCalendarDay: (day: string) => string,
): string {
  return [periodStart, periodEnd].filter((day): day is string => !!day)
    .map(day => formatCalendarDay(day)).join(' – ');
}
