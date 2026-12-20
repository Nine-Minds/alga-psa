/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listMock = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('@alga-psa/client-portal/actions', () => ({
  listClientSharedAudits: (...args: unknown[]) => listMock(...args),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, any>) => {
      const template = options?.defaultValue ?? key;
      if (typeof template !== 'string' || !options) return template;
      return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
        options[token] === undefined ? match : String(options[token]),
      );
    },
  }),
  useFormatters: () => ({ formatDate: (value: string) => value }),
}));
// The shared table stands in as the rows it would paint, run through this list's own column
// renderers, with the row click it is given.
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns, onRowClick }: any) => (
    <table id={id}>
      <tbody>
        {data.map((row: any, index: number) => (
          <tr key={index} data-testid={`row-${row.audit_id}`} onClick={() => onRowClick?.(row)}>
            {columns.map((column: any, cell: number) => (
              <td key={cell}>
                {column.render
                  ? column.render(row[column.dataIndex as string], row, index)
                  : String(row[column.dataIndex as string] ?? '')}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

import { ClientAuditReportList } from './ClientAuditReportList';

function audit(overrides: Record<string, unknown> = {}) {
  return {
    audit_id: 'au-1',
    location: 'Emerald City HQ',
    started_at: '2026-12-01T09:00:00.000Z',
    completed_at: '2026-12-01T11:30:00.000Z',
    shared_at: '2026-12-02T08:00:00.000Z',
    expected_count: 4,
    present_count: 3,
    missing_count: 1,
    unexpected_count: 0,
    ...overrides,
  };
}

describe('ClientAuditReportList', () => {
  beforeEach(() => {
    listMock.mockReset();
    push.mockReset();
  });
  afterEach(cleanup);

  it('lists a shared audit with its location, date and counts', async () => {
    listMock.mockResolvedValue({ audits: [audit()], total: 1, restrictedByAssetScope: false });

    const { container } = render(<ClientAuditReportList />);

    expect(await screen.findByText('Emerald City HQ')).toBeTruthy();
    expect(container.querySelector('#client-audit-report-list-table')).toBeTruthy();
    expect(screen.getByText('2026-12-01T11:30:00.000Z')).toBeTruthy();
    expect(screen.getByText('3')).toBeTruthy();
    expect(screen.getByText('1')).toBeTruthy();
  });

  it('opens the run the row names', async () => {
    listMock.mockResolvedValue({ audits: [audit()], total: 1, restrictedByAssetScope: false });

    render(<ClientAuditReportList />);
    await screen.findByText('Emerald City HQ');

    await userEvent.click(screen.getByTestId('row-au-1'));

    expect(push).toHaveBeenCalledWith('/client-portal/reports/audits/au-1');
  });

  it('tells a viewer with nothing shared that their provider has shared nothing', async () => {
    listMock.mockResolvedValue({ audits: [], total: 0, restrictedByAssetScope: false });

    render(<ClientAuditReportList />);

    expect(await screen.findByText('Your provider has not shared a site audit with you yet.')).toBeTruthy();
  });

  it('tells a scope-narrowed viewer it is their own access, not a missing share', async () => {
    // Chasing the provider over an audit they did share would be the wrong next step.
    listMock.mockResolvedValue({ audits: [], total: 0, restrictedByAssetScope: true });

    render(<ClientAuditReportList />);

    expect(
      await screen.findByText(/shown only to people who can see all of your devices/),
    ).toBeTruthy();
  });

  it('shows the server refusal rather than an empty list', async () => {
    listMock.mockResolvedValue({ permissionError: 'Permission denied: The site audit report is not enabled for your account' });

    render(<ClientAuditReportList />);

    expect(
      await screen.findByText('Permission denied: The site audit report is not enabled for your account'),
    ).toBeTruthy();
  });
});
