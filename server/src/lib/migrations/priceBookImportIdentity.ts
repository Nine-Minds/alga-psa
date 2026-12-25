import { createHash } from 'node:crypto';
import type { CsvFormat } from '@alga-psa/core/csvFile';

export interface PriceBookImportSource {
  sourceDigest: string;
  priceBookId: string;
  mapping: Record<string, string>;
  resolvedImportCurrency: string | null;
  /** What the user corrected in how a CSV file is read. */
  chosenFormat?: Partial<CsvFormat>;
  /** How the CSV file is read; absent for a workbook. */
  readAs?: CsvFormat;
}

/**
 * Names one price book upload, so that the same upload finds its earlier job. The format of the file is part of it when
 * the user corrected it, and when its text is not UTF-8 or its amounts have decimal commas: imports used to misread such
 * files, and a job from then must not be found again. Any other upload keeps the identity it always had.
 */
export function priceBookImportIdentity({
  sourceDigest, priceBookId, mapping, resolvedImportCurrency, chosenFormat, readAs,
}: PriceBookImportSource): string {
  const sorted = (value: object) => Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  const formatMatters = readAs && (chosenFormat || readAs.encoding !== 'utf-8' || readAs.decimalMark !== 'point');
  return createHash('sha256').update(JSON.stringify({
    sourceDigest,
    priceBookId,
    mapping: sorted(mapping),
    resolvedImportCurrency,
    ...(formatMatters ? { format: sorted(readAs) } : {}),
  })).digest('hex');
}
