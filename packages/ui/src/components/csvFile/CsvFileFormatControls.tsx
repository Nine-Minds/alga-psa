'use client';

import React, { useMemo, useState } from 'react';
import { CSV_DELIMITERS, CSV_ENCODINGS, type CsvDelimiter, type CsvEncoding, type CsvFormat, type CsvUnevenRow } from '@alga-psa/core/csvFile';
import { Alert, AlertDescription } from '../Alert';
import CustomSelect from '../CustomSelect';
import { useTranslation } from '../../lib/i18n/client';

export interface CsvFileFormatControlsProps {
  /** Prefix for the element ids. */
  id: string;
  format: CsvFormat;
  detected: Pick<CsvFormat, 'encoding' | 'delimiter'>;
  /** Reads the file the way the user says. Returns why that failed, or null; the format in use then stays. */
  onChange(change: Partial<CsvFormat>): string | null | Promise<string | null>;
  /** For imports with number columns. */
  showDecimalMark?: boolean;
  /** Rows of the file; one of them is shown so that wrong letters or columns are noticed. */
  sampleRows?: ReadonlyArray<readonly string[]>;
  disabled?: boolean;
}

/** Windows itself calls Windows-1252 "ANSI". */
const ENCODING_NAMES: Record<CsvEncoding, string> = {
  'utf-8': 'UTF-8', 'windows-1252': 'Windows-1252 (ANSI)', 'utf-16le': 'UTF-16 LE', 'utf-16be': 'UTF-16 BE',
};

function useDelimiterNames(): Record<CsvDelimiter, string> {
  const { t } = useTranslation('common');
  return {
    ',': t('csvFile.format.comma', { defaultValue: 'Comma (,)' }),
    ';': t('csvFile.format.semicolon', { defaultValue: 'Semicolon (;)' }),
    '\t': t('csvFile.format.tab', { defaultValue: 'Tab' }),
    '|': t('csvFile.format.pipe', { defaultValue: 'Vertical bar (|)' }),
  };
}

export interface CsvFileFormatSummaryProps {
  id: string;
  format: CsvFormat;
  /** For imports with number columns. */
  showDecimalMark?: boolean;
}

/** How a CSV file was read, for an import where that cannot be changed. */
export function CsvFileFormatSummary({ id, format, showDecimalMark = false }: CsvFileFormatSummaryProps): React.JSX.Element {
  const { t } = useTranslation('common');
  const delimiters = useDelimiterNames();
  const parts = [
    [t('csvFile.format.encoding', { defaultValue: 'Text encoding' }), ENCODING_NAMES[format.encoding]],
    [t('csvFile.format.delimiter', { defaultValue: 'Column separator' }), delimiters[format.delimiter]],
    ...(showDecimalMark ? [[t('csvFile.format.decimalMark', { defaultValue: 'Decimal mark' }), format.decimalMark === 'comma'
      ? t('csvFile.format.decimalComma', { defaultValue: 'Comma (12,50)' })
      : t('csvFile.format.decimalPoint', { defaultValue: 'Point (12.50)' })]] : []),
  ];
  return (
    <p id={id} className="text-xs text-[rgb(var(--color-text-500))]">
      {parts.map(([name, value]) => `${name}: ${value}`).join(' · ')}
    </p>
  );
}

const NO_ROWS: ReadonlyArray<readonly string[]> = [];
const MAX_SAMPLE_LENGTH = 160;
const NOT_ASCII = /[^\x00-\x7f]/;

/** How the chosen CSV file is read: detected from the file, and the user's to correct. */
export function CsvFileFormatControls({
  id, format, detected, onChange, showDecimalMark = false, sampleRows = NO_ROWS, disabled = false,
}: CsvFileFormatControlsProps): React.JSX.Element {
  const { t } = useTranslation('common');
  const [failure, setFailure] = useState<string | null>(null);
  const change = async (next: Partial<CsvFormat>) => setFailure(await onChange(next));
  // After a failed change the lists still show the format in use. Picking that one again is no change of value, so the
  // message goes as soon as a list is opened.
  const forgetFailure = (open: boolean) => { if (open) setFailure(null); };
  const delimiters = useDelimiterNames();
  const option = (value: string, name: string, isDetected: boolean) => ({
    value,
    label: isDetected ? t('csvFile.format.detected', { defaultValue: '{{name}} – detected', name }) : name,
  });
  const offered: readonly CsvDelimiter[] = [format.delimiter, detected.delimiter].includes('|') ? [...CSV_DELIMITERS, '|'] : CSV_DELIMITERS;
  const sampleText = useMemo(() => {
    const sample = sampleRows.find((cells) => cells.some((cell) => NOT_ASCII.test(cell))) ?? sampleRows[0];
    return sample?.filter(Boolean).join(' · ');
  }, [sampleRows]);

  return (
    <div id={`${id}-csv-format`} className="mb-block rounded-md border border-[rgb(var(--color-border-200))] p-3">
      <div className="flex flex-wrap gap-field">
        <CustomSelect
          id={`${id}-csv-encoding`}
          label={t('csvFile.format.encoding', { defaultValue: 'Text encoding' })}
          options={CSV_ENCODINGS.map((encoding) => option(encoding, ENCODING_NAMES[encoding], encoding === detected.encoding))}
          value={format.encoding}
          onOpenChange={forgetFailure}
          onValueChange={(encoding) => void change({ encoding: encoding as CsvEncoding })}
          disabled={disabled}
        />
        <CustomSelect
          id={`${id}-csv-delimiter`}
          label={t('csvFile.format.delimiter', { defaultValue: 'Column separator' })}
          options={offered.map((delimiter) => option(delimiter, delimiters[delimiter], delimiter === detected.delimiter))}
          value={format.delimiter}
          onOpenChange={forgetFailure}
          onValueChange={(delimiter) => void change({ delimiter: delimiter as CsvDelimiter })}
          disabled={disabled}
        />
        {showDecimalMark && (
          <CustomSelect
            id={`${id}-csv-decimal-mark`}
            label={t('csvFile.format.decimalMark', { defaultValue: 'Decimal mark' })}
            options={[
              { value: 'point', label: t('csvFile.format.decimalPoint', { defaultValue: 'Point (12.50)' }) },
              { value: 'comma', label: t('csvFile.format.decimalComma', { defaultValue: 'Comma (12,50)' }) },
            ]}
            value={format.decimalMark}
            onOpenChange={forgetFailure}
            onValueChange={(mark) => void change({ decimalMark: mark as CsvFormat['decimalMark'] })}
            disabled={disabled}
          />
        )}
      </div>
      {failure && (
        <Alert id={`${id}-csv-format-error`} variant="destructive"><AlertDescription>{failure}</AlertDescription></Alert>
      )}
      <p className="mt-2 text-xs text-[rgb(var(--color-text-500))]">
        {t('csvFile.format.help', { defaultValue: 'Change these if letters look wrong or the columns do not match.' })}
      </p>
      {sampleText && (
        <p id={`${id}-csv-sample`} className="mt-1 break-words text-xs text-[rgb(var(--color-text-500))]">
          {t('csvFile.format.sample', { defaultValue: 'Example row:' })}{' '}
          {sampleText.length > MAX_SAMPLE_LENGTH ? `${sampleText.slice(0, MAX_SAMPLE_LENGTH)}…` : sampleText}
        </p>
      )}
    </div>
  );
}

const LISTED_ROWS = 20;

export interface CsvUnevenRowsNoticeProps {
  id: string;
  rows: readonly CsvUnevenRow[];
  /** Whether the file has other rows, which can be imported. */
  hasUsableRows: boolean;
  textOf(row: CsvUnevenRow): string;
}

/** The rows that are left out because their cells cannot be assigned to columns. */
export function CsvUnevenRowsNotice({ id, rows, hasUsableRows, textOf }: CsvUnevenRowsNoticeProps): React.JSX.Element | null {
  const { t } = useTranslation('common');
  if (rows.length === 0) return null;
  return (
    <Alert id={`${id}-csv-uneven-rows`} variant={hasUsableRows ? 'warning' : 'destructive'} className="mb-block">
      <AlertDescription>
        <p className="font-medium">
          {hasUsableRows
            ? t('csvFile.unevenRows.heading', { defaultValue: 'Rows with the wrong number of columns, which will be left out: {{rows}}', rows: rows.length })
            : t('csvFile.unevenRows.none', { defaultValue: 'No row has as many columns as the header row, so nothing can be imported. Check the column separator, or correct the file.' })}
        </p>
        <ul className="mt-1 max-h-40 overflow-y-auto text-sm">
          {rows.slice(0, LISTED_ROWS).map((row) => <li key={row.row}>{textOf(row)}</li>)}
          {rows.length > LISTED_ROWS && (
            <li>{t('csvFile.unevenRows.more', { defaultValue: '…and {{rows}} more', rows: rows.length - LISTED_ROWS })}</li>
          )}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
