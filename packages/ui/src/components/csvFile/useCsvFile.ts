'use client';

import { useCallback, useMemo, useRef, useState } from 'react';
import {
  CsvReadError, csvReadErrorCopy, readCsvFile,
  type CsvFileContents, type CsvFormat, type CsvUnevenRow, type ReadCsvFileOptions,
} from '@alga-psa/core/csvFile';
import { useTranslation } from '../../lib/i18n/client';

export interface CsvFileReader {
  /** The chosen file as last read; null before that, or when it could not be read. */
  contents: CsvFileContents | null;
  /** Reads a file the user chose. Rejects with what `errorText` explains. */
  open(file: File): Promise<CsvFileContents>;
  /** Reads the same file again the way the user says. When that fails, the previous reading stays. */
  change(format: Partial<CsvFormat>): CsvFileContents;
  clear(): void;
  /** What is wrong with the file, in the user's language. Null for any other error. */
  errorText(error: unknown): string | null;
  unevenRowText(row: CsvUnevenRow): string;
  /** Why a value with two meanings was not read. */
  ambiguousText(kind: 'number' | 'date', column: string, value: string): string;
}

/** Reads the CSV file of one import dialog, and reads it again when the user corrects the detected format. */
export function useCsvFile(options: Pick<ReadCsvFileOptions, 'literalInnerQuotes' | 'decode'> = {}): CsvFileReader {
  const { t } = useTranslation('common');
  const { literalInnerQuotes, decode } = options;
  const [contents, setContents] = useState<CsvFileContents | null>(null);
  const bytes = useRef<ArrayBuffer | null>(null);
  /** Only what the user chose, so that the decimal mark keeps following the separator. */
  const chosen = useRef<Partial<CsvFormat>>({});

  const clear = useCallback(() => {
    bytes.current = null;
    chosen.current = {};
    setContents(null);
  }, []);

  const open = useCallback(async (file: File) => {
    clear();
    const source = await file.arrayBuffer();
    const read = readCsvFile(source, { literalInnerQuotes, decode });
    bytes.current = source;
    setContents(read);
    return read;
  }, [clear, literalInnerQuotes, decode]);

  const change = useCallback((format: Partial<CsvFormat>) => {
    if (!bytes.current) throw new Error('No CSV file was opened');
    const next = { ...chosen.current, ...format };
    const read = readCsvFile(bytes.current, { format: next, literalInnerQuotes, decode });
    chosen.current = next;
    setContents(read);
    return read;
  }, [literalInnerQuotes, decode]);

  return useMemo(() => {
    const errorText = (error: unknown) => {
      if (!(error instanceof CsvReadError)) return null;
      const { key, defaultValue, params } = csvReadErrorCopy(error.code, error.detail);
      return t(key, { defaultValue, ...params });
    };
    return {
      contents, open, change, clear, errorText,
      unevenRowText: (row) => errorText(new CsvReadError('column_count', { ...row }))!,
      ambiguousText: (kind, column, value) => (kind === 'number'
        ? t('csvFile.values.ambiguousNumber', {
          defaultValue: '{{column}}: "{{value}}" can mean a decimal number or thousands, so it is not imported. Change the decimal mark, or correct the file.',
          column, value,
        })
        : t('csvFile.values.ambiguousDate', {
          defaultValue: '{{column}}: "{{value}}" does not say which number is the day and which the month, so it is not imported. Write it as 2026-12-24 or 24.12.2026.',
          column, value,
        })),
    };
  }, [contents, open, change, clear, t]);
}
