/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { IInactiveLineWorkNotice } from '@alga-psa/types';
import { InactiveLineWorkNotices } from '../../../../../packages/billing/src/components/billing-dashboard/InactiveLineWorkNotices';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options: Record<string, unknown> = {}) =>
      String(options.defaultValue).replace(/{{(\w+)}}/g, (_match, name) => String(options[name])),
  }),
  useFormatters: () => ({
    formatDate: (value: string) => value,
    formatNumber: (value: number, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat('de', options).format(value),
  }),
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => (
    <table>
      <tbody>
        {data.map((row: any) => (
          <tr key={row.recordId}>
            {columns.map((col: any) => <td key={col.dataIndex}>{col.render(row[col.dataIndex], row)}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

const time: IInactiveLineWorkNotice = {
  kind: 'time', recordId: 'entry-1', clientId: 'client-1', clientName: 'Acme Corp', contractLineId: 'line-1',
  contractLineName: 'Hourly Support', serviceName: 'Remote Support', workItemLabel: '#T-100 Printer down',
  technicianName: 'Ada Lovelace', workDate: '2024-12-20', quantity: 90, unitOfMeasure: null, disposition: 'line_inactive',
};

describe('InactiveLineWorkNotices', () => {
  it('renders nothing when there is no such work', () => {
    const { container } = render(<InactiveLineWorkNotices notices={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows time in hours and usage in its own unit, both in the number format of the locale', () => {
    render(<InactiveLineWorkNotices notices={[
      time,
      { ...time, recordId: 'entry-2', quantity: 100 },
      { ...time, kind: 'usage', recordId: 'usage-1', serviceName: 'Backup storage', workItemLabel: null, technicianName: null, quantity: 5.5, unitOfMeasure: 'GB' },
    ]} />);
    expect(screen.getByText(/^Not billed/)).toBeTruthy();
    const cells = screen.getAllByRole('row').map((row) => [...row.querySelectorAll('td')].map((cell) => cell.textContent));
    expect(cells).toEqual([
      ['Acme Corp', 'Hourly Support', 'Remote Support · #T-100 Printer down', 'Ada Lovelace', '2024-12-20', '1,50 h'],
      ['Acme Corp', 'Hourly Support', 'Remote Support · #T-100 Printer down', 'Ada Lovelace', '2024-12-20', '1,67 h'],
      ['Acme Corp', 'Hourly Support', 'Backup storage', '', '2024-12-20', '5,5 GB'],
    ]);
  });
});
