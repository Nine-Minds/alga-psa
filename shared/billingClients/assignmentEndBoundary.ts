/** Assignment end dates are inclusive calendar dates; recurring ranges are half-open.
 * Authored line ends are already exclusive and must not be shifted.
 */
export function assignmentEndExclusive(endDate: string | null | undefined): string | null {
  if (!endDate) return null;
  const date = new Date(`${endDate.slice(0, 10)}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}
