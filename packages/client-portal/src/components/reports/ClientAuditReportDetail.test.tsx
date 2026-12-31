/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toCsv } from '@alga-psa/ui/lib/csv';

const auditMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  default: ({ children, ...rest }: any) => <a {...rest}>{children}</a>,
}));
const recordMock = vi.hoisted(() => vi.fn());
vi.mock('./ClientReportsShell', () => ({ useReportRecord: recordMock }));
vi.mock('@alga-psa/client-portal/actions', () => ({
  getClientSharedAudit: (...args: unknown[]) => auditMock(...args),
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
// The shared table and tab strip stand in as what they would paint: the rows through this screen's
// own column renderers, and the segment labels as buttons that switch it.
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns }: any) => (
    <table id={id}>
      <tbody>
        {data.map((row: any, index: number) => (
          <tr key={index}>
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
vi.mock('@alga-psa/ui/components/CustomTabs', () => ({
  CustomTabs: ({ idPrefix, tabs, onTabChange }: any) => (
    <div>
      {tabs.map((tab: any) => (
        <button key={tab.id} id={`${idPrefix}-${tab.id}`} type="button" onClick={() => onTabChange?.(tab.id)}>
          {tab.label}
        </button>
      ))}
    </div>
  ),
}));

import { buildAuditCsv, ClientAuditReportDetail } from './ClientAuditReportDetail';

const t = (key: string, options?: Record<string, any>) => {
  const template = options?.defaultValue ?? key;
  if (typeof template !== 'string' || !options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};

function item(result: string, device: Record<string, unknown> | null, assetId: string | null) {
  return { asset_id: assetId, result, device } as any;
}

function device(overrides: Record<string, unknown> = {}) {
  return {
    asset_id: 'a1',
    name: 'Emerald Workstation',
    asset_type: 'workstation',
    serial_number: 'OZ-1234',
    asset_tag: 'TAG-1',
    status: 'active',
    location: 'Throne Room',
    ...overrides,
  };
}

const audit = {
  audit_id: 'au-1',
  location: 'Emerald City HQ',
  started_at: '2026-12-01T09:00:00.000Z',
  completed_at: '2026-12-01T11:30:00.000Z',
  shared_at: '2026-12-02T08:00:00.000Z',
  expected_count: 2,
  present_count: 1,
  missing_count: 1,
  unexpected_count: 1,
  present: [item('present', device(), 'a1')],
  missing: [item('missing', device({ asset_id: 'a2', name: 'Lost Printer', asset_type: 'printer', serial_number: 'OZ-9', asset_tag: null }), 'a2')],
  // A device found on site that belongs to somebody else: counted, never named.
  unexpected: [item('unexpected', null, null)],
  truncated: false,
} as any;

describe('ClientAuditReportDetail', () => {
  beforeEach(() => {
    auditMock.mockReset();
  });
  afterEach(cleanup);

  it('counts all three lists and opens on the devices found', async () => {
    auditMock.mockResolvedValue(audit);

    const { container } = render(<ClientAuditReportDetail auditId="au-1" />);

    expect(await screen.findAllByText('Emerald Workstation')).not.toHaveLength(0);
    for (const section of ['present', 'missing', 'unexpected']) {
      expect(container.querySelector(`#client-audit-report-segments-${section}`)).toBeTruthy();
    }
    expect(screen.getAllByText('Devices not found').length).toBeGreaterThan(0);
    // The page is named after the audited site, with the audit date under it.
    expect(recordMock).toHaveBeenLastCalledWith('Emerald City HQ', 'Audited 2026-12-01T11:30:00.000Z');
  });

  it('switches to the devices that were not found', async () => {
    auditMock.mockResolvedValue(audit);

    const { container } = render(<ClientAuditReportDetail auditId="au-1" />);
    await screen.findAllByText('Emerald Workstation');

    await userEvent.click(container.querySelector('#client-audit-report-segments-missing') as Element);

    expect(container.querySelector('#client-audit-report-section-missing')).toBeTruthy();
    expect(screen.getAllByText('Lost Printer').length).toBeGreaterThan(0);
  });

  it('says the lists are capped only when the walk was bigger than them', async () => {
    auditMock.mockResolvedValue(audit);
    const { container } = render(<ClientAuditReportDetail auditId="au-1" />);
    await screen.findAllByText('Emerald Workstation');
    expect(container.querySelector('#client-audit-report-truncated')).toBeNull();

    cleanup();
    auditMock.mockResolvedValue({ ...audit, truncated: true });
    const capped = render(<ClientAuditReportDetail auditId="au-1" />);
    await screen.findAllByText('Emerald Workstation');

    const note = capped.container.querySelector('#client-audit-report-truncated');
    expect(note?.textContent).toContain('the counts above cover the whole audit');
    // The reader is told the rows are a subset, so the tiles still add up.
    expect(note?.textContent).toContain('3 devices');
  });

  it('redacts an unexpected device that is not the client\'s, instead of naming it', async () => {
    auditMock.mockResolvedValue(audit);

    const { container } = render(<ClientAuditReportDetail auditId="au-1" />);
    await screen.findAllByText('Emerald Workstation');

    await userEvent.click(container.querySelector('#client-audit-report-segments-unexpected') as Element);

    expect(
      await screen.findAllByText('A device that is not in your inventory'),
    ).not.toHaveLength(0);
  });

  it('exports every section, with the redacted row kept unnamed', () => {
    const csv = toCsv(buildAuditCsv(audit, t));

    const lines = csv.split('\n');
    expect(lines[1]).toBe('Result,Device,Type,Serial / tag,Location');
    expect(lines[2]).toBe('Devices found,Emerald Workstation,Workstations,OZ-1234 / TAG-1,Throne Room');
    expect(lines[3]).toBe('Devices not found,Lost Printer,Printers,OZ-9,Throne Room');
    expect(lines[4]).toBe('Devices not expected here,A device that is not in your inventory,,,');
    expect(buildAuditCsv(audit, t).filename).toBe('site-audit-au-1');
    for (const forbidden of ['purchase', 'cost', 'vendor', 'notes', 'marked']) {
      expect(csv.toLowerCase()).not.toContain(forbidden);
    }
  });

  it('reads an unshared or missing audit as no longer available', async () => {
    auditMock.mockResolvedValue(null);

    const { container } = render(<ClientAuditReportDetail auditId="au-1" />);

    expect(await screen.findByText('This site audit is no longer available.')).toBeTruthy();
    expect(container.querySelector('#client-audit-report-items-table')).toBeNull();
  });

  it('shows the server refusal rather than an empty audit', async () => {
    auditMock.mockResolvedValue({ permissionError: 'Permission denied: The site audit report is not enabled for your account' });

    render(<ClientAuditReportDetail auditId="au-1" />);

    expect(
      await screen.findByText('Permission denied: The site audit report is not enabled for your account'),
    ).toBeTruthy();
  });
});
