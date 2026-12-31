/** @vitest-environment jsdom */

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PrintableDocument } from './PrintableDocument';
import type { CsvDocument } from '../lib/csv';

afterEach(cleanup);

const document_: CsvDocument = {
  filename: 'sla-attainment-30d',
  sections: [
    {
      title: 'SLA Attainment',
      headers: ['Metric', 'Value'],
      rows: [
        ['Overall compliance %', 92.5],
        ['Tracked tickets', 118],
      ],
    },
    {
      title: 'Breach rate by priority',
      headers: ['Label', 'Total', 'Breached'],
      rows: [['High', 12, 1]],
    },
    {
      title: 'Tickets at risk',
      headers: ['Ticket', 'Client'],
      rows: [],
    },
  ],
};

describe('PrintableDocument', () => {
  it('marks a print region the print stylesheet will keep', () => {
    const { container } = render(<PrintableDocument id="sla-print" title="SLA Attainment" document={document_} />);

    // Without this the whole document is hidden in print mode and Print produces a blank page.
    const region = container.querySelector('.app-print-root');
    expect(region).toBeTruthy();
    expect(region?.id).toBe('sla-print');
    // ...and nothing of it shows on screen.
    expect(region?.classList.contains('app-print-only')).toBe(true);
  });

  it('prints every section of the export document, headers and cells alike', () => {
    render(<PrintableDocument title="SLA Attainment" subtitle="2026-01-01 – 2026-01-31" document={document_} />);

    expect(screen.getByText('2026-01-01 – 2026-01-31')).toBeTruthy();
    expect(screen.getByText('Breach rate by priority')).toBeTruthy();
    expect(screen.getByText('Overall compliance %')).toBeTruthy();
    expect(screen.getByText('92.5')).toBeTruthy();
    expect(screen.getByText('Tracked tickets')).toBeTruthy();
    expect(screen.getAllByText('Total').length).toBe(1);
  });

  it('does not repeat the report title as its first table heading', () => {
    render(<PrintableDocument title="SLA Attainment" document={document_} />);

    // The <h1> says it; a section titled the same would print it twice.
    expect(screen.getAllByText('SLA Attainment')).toHaveLength(1);
  });

  it('says so where a section loaded nothing', () => {
    render(<PrintableDocument title="SLA Attainment" document={document_} emptyMessage="No data for this report." />);

    expect(screen.getByText('No data for this report.')).toBeTruthy();
  });

  it('prints nothing at all until a payload has loaded', () => {
    const { container } = render(<PrintableDocument title="SLA Attainment" document={null} />);

    expect(container.querySelector('.app-print-root')).toBeNull();
  });
});
