import type { RecordsExportContent, RecordsExportFormat } from './definition';

type ApiRecord = Record<string, unknown>;

/** A date in a CSV of the API has always been written out; only JSON carries it as ISO text. */
const csvRecord = (record: ApiRecord): ApiRecord =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [key, value instanceof Date ? String(value) : value]));

/**
 * Whole API records as the REST API sends them: the response envelope around JSON, and a CSV column per field. What a
 * caller may not read is the same for every record of a collection, so the first batch names all the columns.
 */
export async function apiRecordsContent(
  format: RecordsExportFormat,
  batches: AsyncIterable<ReadonlyArray<ApiRecord>>,
  { fields, envelope = { head: '{"data":[', tail: ']}' } }: { fields?: readonly string[]; envelope?: { head: string; tail: string } } = {},
): Promise<RecordsExportContent> {
  if (format === 'json') return { columns: [], rows: batches, envelope };
  const source = batches[Symbol.asyncIterator]();
  let next = await source.next();
  while (!next.done && next.value.length === 0) next = await source.next();
  const keys = next.done ? [] : fields ?? [...new Set(next.value.flatMap((record) => Object.keys(record)))];
  return {
    columns: keys.map((key) => ({ key, header: key })),
    rows: (async function* () {
      for (; !next.done; next = await source.next()) yield next.value.map(csvRecord);
    })(),
  };
}
