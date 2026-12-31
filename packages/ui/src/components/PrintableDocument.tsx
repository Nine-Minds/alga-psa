'use client';

import * as React from 'react';
import type { CsvCell, CsvDocument } from '../lib/csv';
import { PrintableDetailHeader } from './PrintableDetailHeader';
import { PrintableTable } from './PrintableTable';

export interface PrintableDocumentProps {
  title: string;
  /** The window the figures cover, under the title. */
  subtitle?: string;
  /** The report's export document, or `null` while nothing has loaded — which prints nothing. */
  document: CsvDocument | null;
  emptyMessage?: string;
  id?: string;
}

type DocumentRow = { index: number; cells: readonly CsvCell[] };

const cellText = (value: CsvCell): string => (value === null || value === undefined ? '' : String(value));

/**
 * A print region built from the report's own export document.
 *
 * The hub puts a Print button beside every report, and the print stylesheet hides everything outside a
 * print region — so a report without one prints a blank page. Reports whose figures are already a set of
 * titled tables (which is what their CSV is) get their printable page from that same document: one
 * source, so Print and Export CSV cannot drift, and no report in the hub is left with a Print button
 * over an unprintable screen.
 */
export function PrintableDocument({
  title,
  subtitle,
  document,
  emptyMessage,
  id,
}: PrintableDocumentProps): React.ReactElement | null {
  if (!document) return null;

  return (
    <div className="app-print-root app-print-only" id={id}>
      <PrintableDetailHeader title={title} subtitle={subtitle} />
      {document.sections.map((section, sectionIndex) => {
        const rows: DocumentRow[] = section.rows.map((cells, index) => ({ index, cells }));
        const width = section.headers?.length ?? Math.max(1, ...section.rows.map((row) => row.length));
        const columns = Array.from({ length: width }, (_unused, column) => ({
          key: String(column),
          header: section.headers?.[column] ?? '',
          render: (row: DocumentRow) => cellText(row.cells[column]),
        }));

        return (
          <PrintableTable<DocumentRow>
            key={sectionIndex}
            // A single-table document usually titles its one section after the report; printing that
            // under the heading it repeats reads as a mistake, so it is dropped.
            title={section.title && section.title !== title ? section.title : undefined}
            rows={rows}
            columns={columns}
            getRowKey={(row) => String(row.index)}
            emptyMessage={emptyMessage}
          />
        );
      })}
    </div>
  );
}

export default PrintableDocument;
