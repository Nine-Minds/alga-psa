/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auditMock = vi.hoisted(() => vi.fn());
const downloads = vi.hoisted(() => [] as Array<{ name: string; body: string }>);

vi.mock('next/link', () => ({
  default: ({ children, ...rest }: any) => <a {...rest}>{children}</a>,
}));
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
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: (props: { id?: string }) => <button type="button" id={props.id}>print</button>,
}));
vi.mock('./reportCsv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./reportCsv')>();
  return {
    ...actual,
    downloadCsv: (name: string, header: string[], rows: string[][]) => {
      downloads.push({ name, body: [header.map(actual.csvCell).join(','), ...rows.map((row) => row.join(','))].join('\r\n') });
    },
  };
});

import { ClientAuditReportDetail } from './ClientAuditReportDetail';

function item(result: string, device: Record<string, unknown> | null, assetId: string | null) {
  return { asset_id: assetId, result, device };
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
};

describe('ClientAuditReportDetail', () => {
  beforeEach(() => {
    auditMock.mockReset();
    downloads.length = 0;
  });
  afterEach(cleanup);

  it('lists the devices found, not found, and not expected there', async () => {
    auditMock.mockResolvedValue(audit);

    const { container } = render(<ClientAuditReportDetail auditId="au-1" />);

    expect(await screen.findAllByText('Emerald Workstation')).not.toHaveLength(0);
    expect(screen.getAllByText('Lost Printer').length).toBeGreaterThan(0);
    for (const section of ['present', 'missing', 'unexpected']) {
      expect(container.querySelector(`#client-audit-report-section-${section}`)).toBeTruthy();
    }
    expect(screen.getAllByText('Devices not found').length).toBeGreaterThan(0);
    // The audit date is on the page, which is what the report is about.
    expect(screen.getAllByText('Audited 2026-12-01T11:30:00.000Z').length).toBeGreaterThan(0);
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

    render(<ClientAuditReportDetail auditId="au-1" />);

    expect(
      await screen.findAllByText('A device that is not in your inventory'),
    ).not.toHaveLength(0);
  });

  it('exports every section, with the redacted row kept unnamed', async () => {
    auditMock.mockResolvedValue(audit);

    const { container } = render(<ClientAuditReportDetail auditId="au-1" />);
    await screen.findAllByText('Emerald Workstation');

    await userEvent.click(container.querySelector('#client-audit-report-export-button') as Element);

    expect(downloads).toHaveLength(1);
    expect(downloads[0].name).toBe('site-audit-au-1.csv');
    const lines = downloads[0].body.split('\r\n');
    expect(lines[0]).toBe('"Result","Device","Type","Serial / tag","Location"');
    expect(lines[1]).toBe('"Devices found","Emerald Workstation","Workstations","OZ-1234 / TAG-1","Throne Room"');
    expect(lines[2]).toBe('"Devices not found","Lost Printer","Printers","OZ-9","Throne Room"');
    expect(lines[3]).toBe('"Devices not expected here","A device that is not in your inventory","","",""');
    for (const forbidden of ['purchase', 'cost', 'vendor', 'notes', 'marked']) {
      expect(downloads[0].body.toLowerCase()).not.toContain(forbidden);
    }
  });

  it('reads an unshared or missing audit as no longer available', async () => {
    auditMock.mockResolvedValue(null);

    const { container } = render(<ClientAuditReportDetail auditId="au-1" />);

    expect(await screen.findByText('This site audit is no longer available.')).toBeTruthy();
    expect(container.querySelector('#client-audit-report-section-present')).toBeNull();
  });

  it('shows the server refusal rather than an empty audit', async () => {
    auditMock.mockResolvedValue({ permissionError: 'Permission denied: The site audit report is not enabled for your account' });

    render(<ClientAuditReportDetail auditId="au-1" />);

    expect(
      await screen.findByText('Permission denied: The site audit report is not enabled for your account'),
    ).toBeTruthy();
  });
});
