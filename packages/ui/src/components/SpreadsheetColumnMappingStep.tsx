'use client';

import React from 'react';
import { Button } from './Button';
import { DataTable } from './DataTable';
import CustomSelect from './CustomSelect';
import type { ColumnDefinition } from '@alga-psa/types';

/**
 * The header-to-field mapping step of a spreadsheet import: one row per source
 * column showing a few sample values and a select for the field it maps to.
 * Extracted from the hand-rolled steps of the client, contact, ticket and task
 * import dialogs; the price book import is its first user.
 *
 * Copy is passed in by the caller (this package has no namespace of its own).
 */
export interface SpreadsheetColumnMappingTarget {
  value: string;
  label: string;
}

export interface SpreadsheetColumnMappingLabels {
  sourceColumn: string;
  sampleValues: string;
  mapsTo: string;
  ignoreColumn: string;
}

export interface SpreadsheetColumnMappingStepProps {
  /** Prefix for the element ids; row selects are `${id}-select-<index>`. */
  id: string;
  headers: readonly string[];
  /** A few parsed rows, keyed by source header. */
  sampleRows: ReadonlyArray<Record<string, string>>;
  targets: readonly SpreadsheetColumnMappingTarget[];
  /** Source header -> target value. A header that is absent is ignored. */
  mapping: Readonly<Record<string, string>>;
  onMappingChange: (mapping: Record<string, string>) => void;
  labels: SpreadsheetColumnMappingLabels;
  savedProposal?: {
    label: string;
    resetLabel: string;
    onReset: () => void;
  };
}

interface MappingRow {
  header: string;
  index: number;
  samples: string;
}

const IGNORE = '__ignore__';

export function SpreadsheetColumnMappingStep({
  id,
  headers,
  sampleRows,
  targets,
  mapping,
  onMappingChange,
  labels,
  savedProposal,
}: SpreadsheetColumnMappingStepProps): React.JSX.Element {
  const rows: MappingRow[] = React.useMemo(
    () => headers.map((header, index) => ({
      header,
      index,
      samples: sampleRows.map((row) => row[header]).filter((value) => value).slice(0, 3).join(' · '),
    })),
    [headers, sampleRows],
  );

  const options = React.useMemo(
    () => [{ value: IGNORE, label: labels.ignoreColumn }, ...targets.map((target) => ({ value: target.value, label: target.label }))],
    [labels.ignoreColumn, targets],
  );

  const setTarget = (header: string, value: string) => {
    if (value === IGNORE) {
      const next = { ...mapping };
      delete next[header];
      onMappingChange(next);
    } else {
      onMappingChange({ ...mapping, [header]: value });
    }
  };

  const columns: ColumnDefinition<MappingRow>[] = [
    { title: labels.sourceColumn, dataIndex: 'header', kind: 'name', sortable: false },
    { title: labels.sampleValues, dataIndex: 'samples', kind: 'longText', keep: 1, sortable: false },
    {
      title: labels.mapsTo,
      dataIndex: 'header',
      kind: 'control',
      keep: 'always',
      id: 'maps-to',
      sortable: false,
      render: (_value: string, record: MappingRow) => (
        <CustomSelect
          id={`${id}-select-${record.index}`}
          options={options}
          value={Object.hasOwn(mapping, record.header) ? mapping[record.header] : IGNORE}
          onValueChange={(value) => setTarget(record.header, value)}
        />
      ),
    },
  ];

  return (
    <>
      {savedProposal && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted-foreground">{savedProposal.label}</span>
          <Button id={`${id}-reset-automatic`} type="button" variant="outline" size="sm" onClick={savedProposal.onReset}>
            {savedProposal.resetLabel}
          </Button>
        </div>
      )}
      <DataTable id={`${id}-table`} data={rows} columns={columns} pagination={false} />
    </>
  );
}

export default SpreadsheetColumnMappingStep;
