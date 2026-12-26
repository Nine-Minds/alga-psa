/**
 * Which row of its file a record was read from, as a spreadsheet counts it: the header row is 1 and blank rows count.
 * Kept beside the record and not in it, so that it is never taken for a column.
 */
const fileRows = new WeakMap<object, number>();

/** Undefined for a record that does not come from a spreadsheet, such as one of a JSON feed. */
export const fileRowOf = (record: object): number | undefined => fileRows.get(record);

export function withFileRow<T extends object>(record: T, row: number | undefined): T {
  if (row !== undefined) fileRows.set(record, row);
  return record;
}
