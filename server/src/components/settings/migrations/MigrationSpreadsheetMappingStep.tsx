'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { CsvFileFormatSummary } from '@alga-psa/ui/components/csvFile/CsvFileFormatControls';
import { Button } from '@alga-psa/ui/components/Button';
import { MappingGrid } from './MappingGrid';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import type { CsvFormat } from '@alga-psa/core/csvFile';
import {
  readMoneyCell,
  validateSpreadsheetMapping,
  type MoneyCellReading,
  type SpreadsheetMappingProblem,
  type SpreadsheetMappingTarget,
} from '@alga-psa/migration-connectors/spreadsheetMapping';
import type { SpreadsheetEntityType } from '@/lib/migrations/spreadsheetInspection';
import { spreadsheetFieldLabel } from './spreadsheetMappingLabels';

/** The answer of /api/migrations/spreadsheet/inspect. */
export interface SpreadsheetColumns {
  headers: string[];
  sampleRows: Array<Record<string, string>>;
  proposedMapping: Record<string, string>;
  inferredMapping: Record<string, string>;
  proposalSource: 'saved' | 'inferred';
  targets: SpreadsheetMappingTarget[];
  anyOf: string[][];
  encoding: CsvFormat['encoding'] | null;
  encodingAssumed: boolean;
  rowCount: number;
  sourceSignature: string;
  /** Absent for a workbook. */
  format?: CsvFormat;
  defaultCurrency?: string;
}

/** True when the server will accept the mapping: every field exists and every required one has a column. */
export function isSpreadsheetMappingComplete(
  entityType: SpreadsheetEntityType, headers: string[], mapping: Record<string, string>,
): boolean {
  return validateSpreadsheetMapping(entityType, headers, mapping).length === 0;
}

const MAX_AMOUNTS_SHOWN = 3;

interface Props {
  entityType: SpreadsheetEntityType;
  columns: SpreadsheetColumns;
  mapping: Record<string, string>;
  onReset: () => void;
  onMappingChange: (mapping: Record<string, string>) => void;
  disabled: boolean;
  problems?: SpreadsheetMappingProblem[];
}

/** Which field each column of the chosen spreadsheet goes to: proposed by the server, and the user's to change. */
export function MigrationSpreadsheetMappingStep({ entityType, columns, mapping, onMappingChange, onReset, disabled, problems = [] }: Props): React.JSX.Element {
  const { t, i18n } = useTranslation('msp/settings');
  const { headers, sampleRows, format, defaultCurrency } = columns;
  const label = (target: string) => spreadsheetFieldLabel(entityType, target, t);
  const allTargets = columns.targets;
  const mapped = new Set(Object.values(mapping));
  const targets = allTargets.map(({ value }) => ({ value, label: label(value) }));
  const links = allTargets.filter((target) => target.link && mapped.has(target.value));
  const requirements = [
    ...allTargets.filter(({ required }) => required).map(({ value }) => [value]),
    ...columns.anyOf,
  ];
  const missing = requirements.some((group) => !group.some((target) => mapped.has(target)));
  const ownTarget = (header: string) => Object.hasOwn(mapping, header) ? mapping[header] : undefined;
  const duplicateProblems = validateSpreadsheetMapping(entityType, headers, mapping)
    .filter((problem) => problem.code === 'duplicate_target');
  const visibleProblems = problems.length ? problems : duplicateProblems;
  const requirementName = (group: string[]) => {
    const fields = group.map(label).join(', ');
    return group.length > 1 ? t('importExport.migration.spreadsheet.mapping.oneOf', { fields }) : fields;
  };
  const problemText = (problem: SpreadsheetMappingProblem) => {
    switch (problem.code) {
      case 'unknown_header':
        return t('importExport.migration.spreadsheet.mapping.unknownHeader', { header: problem.header });
      case 'unknown_target':
        return t('importExport.migration.spreadsheet.mapping.unknownTarget', { header: problem.header });
      case 'duplicate_target':
        return t('importExport.migration.spreadsheet.mapping.duplicateTarget', { field: label(problem.target) });
      case 'missing_required':
        return t('importExport.migration.spreadsheet.mapping.missingField', { fields: requirementName(problem.targets) });
      case 'mapping_too_large':
        return t('importExport.migration.spreadsheet.mapping.mappingTooLarge');
      case 'malformed_mapping':
        return t('importExport.migration.spreadsheet.mapping.malformedMapping');
    }
  };

  const money = new Set(allTargets.filter((target) => target.money).map((target) => target.value));
  const amounts = headers.filter((header) => money.has(ownTarget(header) ?? '')).flatMap((header) => sampleRows
    .filter((row) => row[header]?.trim())
    .slice(0, MAX_AMOUNTS_SHOWN)
    .map((row) => ({ header, value: row[header].trim(), reading: readMoneyCell(row, header, mapping, { defaultCurrency, decimalMark: format?.decimalMark }) })));
  const minorHeaders = headers.filter((header) => money.has(ownTarget(header) ?? '') && /minor\s*$/i.test(header));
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
    <fieldset id="amp-spreadsheet-mapping" disabled={disabled} className="m-0 min-w-0 space-y-4 border-0 p-0">
      <p className="text-sm text-muted-foreground">
        {t('importExport.migration.spreadsheet.mapping.help', {
          defaultValue: 'Check which field each column goes to. Columns without a field are kept as extra fields.',
        })}
      </p>
      {format && <CsvFileFormatSummary id="amp-spreadsheet-format" format={format} showDecimalMark={money.size > 0} />}
      {columns.encodingAssumed && (
        <Alert id="amp-spreadsheet-encoding-assumed" variant="warning"><AlertDescription>
          {t('importExport.migration.conversion.encodingAssumed', { encoding: columns.encoding })}
        </AlertDescription></Alert>
      )}
      {columns.proposalSource === 'saved' && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <p>{t('importExport.migration.spreadsheet.mapping.saved')}</p>
          <Button id="amp-spreadsheet-reset-mapping" variant="outline" size="sm" disabled={disabled}
            onClick={onReset}>
            {t('importExport.migration.spreadsheet.mapping.reset')}
          </Button>
        </div>
      )}
      {columns.proposalSource === 'inferred' && Object.keys(columns.inferredMapping).length === 0 && (
        <p className="text-sm text-muted-foreground">{t('importExport.migration.spreadsheet.mapping.noRecognition')}</p>
      )}
      {requirements.length > 0 && (
        <section id={missing ? 'amp-spreadsheet-mapping-required' : undefined} className="text-sm">
          <h5 className="font-medium">{t('importExport.migration.spreadsheet.mapping.requirements')}</h5>
          <ul>
            {requirements.map((group) => {
              const fields = requirementName(group);
              return <li key={group[0]}>{group.some((target) => mapped.has(target))
                ? t('importExport.migration.spreadsheet.mapping.mappedField', { fields })
                : t('importExport.migration.spreadsheet.mapping.missingField', { fields })}</li>;
            })}
          </ul>
        </section>
      )}
      {visibleProblems.length > 0 && (
        <Alert id="amp-spreadsheet-mapping-problems" variant="destructive">
          <AlertDescription><ul>{visibleProblems.map((problem, index) => <li key={index}>{problemText(problem)}</li>)}</ul></AlertDescription>
        </Alert>
      )}
      <MappingGrid
        idPrefix="amp-spreadsheet-mapping-select"
        sourceNames={headers}
        targetOptions={targets}
        mapping={mapping}
        onChange={onMappingChange}
        disabled={disabled}
        uniqueTargets
        unassignedLabel={t('importExport.migration.spreadsheet.mapping.ignore')}
        detail={(header) => sampleRows.map((row) => Object.hasOwn(row, header) ? row[header] : '').filter(Boolean).slice(0, 3).join(' · ')}
        columnLabels={[
          t('importExport.migration.spreadsheet.mapping.sourceColumn'),
          t('importExport.migration.spreadsheet.mapping.sampleValues'),
          t('importExport.migration.spreadsheet.mapping.mapsTo'),
        ]}
      />
      {links.length > 0 && (
        <Alert id="amp-spreadsheet-mapping-links" variant="warning"><AlertDescription>
          {t('importExport.migration.spreadsheet.mapping.links', {
            defaultValue: 'One spreadsheet holds only one type of record, so these links cannot be found: {{fields}}. An import with values in such a column is refused.',
            fields: links.map((target) => label(target.value)).join(', '),
          })}
        </AlertDescription></Alert>
      )}
      {amounts.length > 0 && (
        <Alert id="amp-spreadsheet-mapping-amounts" variant={amounts.every(({ reading }) => reading.ok) && minorHeaders.length === 0 ? 'info' : 'warning'}>
          <AlertDescription>
            <p className="font-medium">
              {t('importExport.migration.spreadsheet.mapping.amounts', { defaultValue: 'This is how the first amounts will be read:' })}
            </p>
            <ul className="mt-1 text-sm">
              {amounts.map(({ header, value, reading }, index) => <li key={index}>{header}: {value} → {readingText(reading)}</li>)}
            </ul>
            {minorHeaders.length > 0 && (
              <p id="amp-spreadsheet-mapping-minor" className="mt-1">
                {t('importExport.migration.spreadsheet.mapping.minorUnits', {
                  defaultValue: 'Amounts are read as decimal amounts, not as cents, also in these columns: {{columns}}.',
                  columns: minorHeaders.join(', '),
                })}
              </p>
            )}
            {savedWithZero && (
              <p id="amp-spreadsheet-mapping-price-zero" className="mt-1">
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
