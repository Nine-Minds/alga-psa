'use client';

import React, { useMemo } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { CsvFileFormatSummary } from '@alga-psa/ui/components/csvFile/CsvFileFormatControls';
import { SpreadsheetColumnMappingStep } from '@alga-psa/ui/components/SpreadsheetColumnMappingStep';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import type { CsvFormat } from '@alga-psa/core/csvFile';
import {
  readMoneyCell,
  spreadsheetMappingTargets,
  validateSpreadsheetMapping,
  type MoneyCellReading,
} from '@alga-psa/migration-connectors/spreadsheetMapping';
import type { SpreadsheetEntityType } from '@/lib/migrations/spreadsheetInspection';
import { spreadsheetFieldLabel } from './spreadsheetMappingLabels';

/** The answer of /api/migrations/jobs/inspect. */
export interface SpreadsheetColumns {
  headers: string[];
  sourceHeaders: string[];
  sampleRows: Array<Record<string, string>>;
  mapping: Record<string, string>;
  proposalSource?: 'saved';
  inferredMapping?: Record<string, string>;
  /** Absent for a workbook. */
  format?: CsvFormat;
  defaultCurrency?: string;
}

/** True when the server will accept the mapping: every field exists and every required one has a column. */
export function isSpreadsheetMappingComplete(entityType: SpreadsheetEntityType, mapping: Record<string, string>): boolean {
  const { invalidTargets, missingRequired } = validateSpreadsheetMapping(entityType, mapping);
  return invalidTargets.length === 0 && missingRequired.allOf.length === 0 && missingRequired.anyOf.length === 0;
}

const MAX_AMOUNTS_SHOWN = 3;

interface Props {
  entityType: SpreadsheetEntityType;
  columns: SpreadsheetColumns;
  mapping: Record<string, string>;
  onMappingChange: (mapping: Record<string, string>) => void;
  onReset: () => void;
  disabled: boolean;
}

/** Which field each column of the chosen spreadsheet goes to: proposed by the server, and the user's to change. */
export function MigrationSpreadsheetMappingStep({ entityType, columns, mapping, onMappingChange, onReset, disabled }: Props): React.JSX.Element {
  const { t, i18n } = useTranslation('msp/settings');
  const { headers, sampleRows, format, defaultCurrency, inferredMapping } = columns;
  const label = (target: string) => spreadsheetFieldLabel(entityType, target, t);
  const allTargets = useMemo(() => spreadsheetMappingTargets(entityType), [entityType]);

  const { missingRequired } = validateSpreadsheetMapping(entityType, mapping);
  const mapped = new Set(Object.values(mapping));
  const required = new Set(validateSpreadsheetMapping(entityType, {}).missingRequired.allOf);
  // A link to another record type cannot find its record, so it is not offered unless the import insists on it or the
  // file has a column of exactly that name.
  const proposed = new Set(Object.values(inferredMapping ?? columns.mapping));
  const targets = allTargets
    .filter((target) => !target.link || required.has(target.value) || proposed.has(target.value))
    .map((target) => ({ value: target.value, label: label(target.value) }));
  const links = allTargets.filter((target) => target.link && (mapped.has(target.value) || required.has(target.value)));

  const missing = [
    ...missingRequired.allOf.map(label),
    ...(missingRequired.anyOf.length > 0
      ? [t('importExport.migration.spreadsheet.mapping.oneOf', {
        defaultValue: 'one of these: {{fields}}',
        fields: missingRequired.anyOf.filter((target) => targets.some(({ value }) => value === target)).map(label).join(', '),
      })]
      : []),
  ];
  const shared = [...mapped].filter((target) => headers.filter((header) => mapping[header] === target).length > 1);

  const money = new Set(allTargets.filter((target) => target.money).map((target) => target.value));
  const amounts = headers.filter((header) => money.has(mapping[header])).flatMap((header) => sampleRows
    .filter((row) => row[header]?.trim())
    .slice(0, MAX_AMOUNTS_SHOWN)
    .map((row) => ({ header, value: row[header].trim(), reading: readMoneyCell(row, header, mapping, { defaultCurrency, decimalMark: format?.decimalMark }) })));
  const minorHeaders = headers.filter((header) => money.has(mapping[header]) && /minor\s*$/i.test(header));
  // Without a currency of the tenant the import refuses such a product instead of saving it.
  const savedWithZero = amounts.some(({ header, reading }) => mapping[header] === 'price_minor' && reading.ok === false
    && (defaultCurrency !== undefined || (reading.reason !== 'currency' && reading.reason !== 'no_currency')));
  const amountText = (minor: number, currency: string) => formatCurrencyFromMinorUnits(minor, i18n.language, currency);
  const readingText = (reading: MoneyCellReading): string => {
    if (reading.ok) return amountText(reading.minor, reading.currency);
    if (reading.reason === 'ambiguous') {
      return t('importExport.migration.spreadsheet.mapping.amountAmbiguous', { defaultValue: 'not imported, because it can mean a decimal number or thousands' });
    }
    if (reading.reason === 'currency' || reading.reason === 'no_currency') {
      return t('importExport.migration.spreadsheet.mapping.amountNoCurrency', { defaultValue: 'not imported, because its currency is missing or unknown' });
    }
    return t('importExport.migration.spreadsheet.mapping.amountUnusable', { defaultValue: 'not imported, because it is not an amount that can be used' });
  };

  return (
    <fieldset id="amp-spreadsheet-mapping" disabled={disabled} className="m-0 min-w-0 space-y-block border-0 p-0">
      <p className="text-sm text-muted-foreground">
        {t('importExport.migration.spreadsheet.mapping.help', {
          defaultValue: 'Check which field each column goes to. Columns without a field are kept as extra fields.',
        })}
      </p>
      {format && <CsvFileFormatSummary id="amp-spreadsheet-format" format={format} showDecimalMark={money.size > 0} />}
      {missing.length > 0 && (
        <Alert id="amp-spreadsheet-mapping-required" variant="warning"><AlertDescription>
          {t('importExport.migration.spreadsheet.mapping.required', {
            defaultValue: 'Choose a column for each required field before you upload. Still missing: {{fields}}.',
            fields: missing.join('; '),
          })}
        </AlertDescription></Alert>
      )}
      <SpreadsheetColumnMappingStep
        id="amp-spreadsheet-mapping"
        headers={headers} sampleRows={sampleRows} targets={targets} mapping={mapping} onMappingChange={onMappingChange}
        savedProposal={columns.proposalSource === 'saved' && inferredMapping ? {
          label: t('importExport.migration.spreadsheet.mapping.savedProposal', { defaultValue: 'Saved mapping' }),
          resetLabel: t('importExport.migration.spreadsheet.mapping.resetAutomatic', { defaultValue: 'Reset to automatic' }),
          onReset,
        } : undefined}
        labels={{
          sourceColumn: t('importExport.migration.spreadsheet.mapping.sourceColumn', { defaultValue: 'Column in file' }),
          sampleValues: t('importExport.migration.spreadsheet.mapping.sampleValues', { defaultValue: 'Sample values' }),
          mapsTo: t('importExport.migration.spreadsheet.mapping.mapsTo', { defaultValue: 'Goes to' }),
          ignoreColumn: t('importExport.migration.spreadsheet.mapping.extraField', { defaultValue: 'Keep as extra field' }),
        }}
      />
      {links.length > 0 && (
        <Alert id="amp-spreadsheet-mapping-links" variant="warning"><AlertDescription>
          {t('importExport.migration.spreadsheet.mapping.links', {
            defaultValue: 'One spreadsheet holds only one type of record, so these links cannot be found: {{fields}}. An import with values in such a column is refused.',
            fields: links.map((target) => label(target.value)).join(', '),
          })}
        </AlertDescription></Alert>
      )}
      {shared.length > 0 && (
        <Alert id="amp-spreadsheet-mapping-shared" variant="info"><AlertDescription>
          {t('importExport.migration.spreadsheet.mapping.shared', {
            defaultValue: 'Several columns go to the same field: {{fields}}. Each record keeps only one of their values.',
            fields: shared.map(label).join(', '),
          })}
        </AlertDescription></Alert>
      )}
      {amounts.length > 0 && (
        <Alert id="amp-spreadsheet-mapping-amounts" variant={amounts.every(({ reading }) => reading.ok) && minorHeaders.length === 0 ? 'info' : 'warning'}>
          <AlertDescription>
            <p className="font-medium">
              {t('importExport.migration.spreadsheet.mapping.amounts', { defaultValue: 'This is how the first amounts will be read:' })}
            </p>
            <ul className="mt-fact text-sm">
              {amounts.map(({ header, value, reading }, index) => <li key={index}>{header}: {value} → {readingText(reading)}</li>)}
            </ul>
            {minorHeaders.length > 0 && (
              <p id="amp-spreadsheet-mapping-minor" className="mt-fact">
                {t('importExport.migration.spreadsheet.mapping.minorUnits', {
                  defaultValue: 'Amounts are read as decimal amounts, not as cents, also in these columns: {{columns}}.',
                  columns: minorHeaders.join(', '),
                })}
              </p>
            )}
            {savedWithZero && (
              <p id="amp-spreadsheet-mapping-price-zero" className="mt-fact">
                {t('importExport.migration.spreadsheet.mapping.priceZero', {
                  defaultValue: 'A new product whose price cannot be read is saved with a price of 0.',
                })}
              </p>
            )}
          </AlertDescription>
        </Alert>
      )}
    </fieldset>
  );
}
