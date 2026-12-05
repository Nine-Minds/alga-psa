/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listMock = vi.hoisted(() => vi.fn());

vi.mock('next/link', () => ({
  default: ({ children, ...rest }: any) => <a {...rest}>{children}</a>,
}));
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
vi.mock('../layout/ClientPortalPageContext', () => ({
  useSetClientPortalHeader: () => undefined,
}));

import { ClientAuditReportList } from './ClientAuditReportList';

function response(overrides: Record<string, unknown> = {}) {
  return { audits: [], total: 0, page: 1, limit: 25, restrictedByAssetScope: false, ...overrides };
}

/**
 * The two reasons this list can be empty read very differently to the person
 * holding it: "nobody has shared one" sends them to their provider, while "you
 * cannot see all the devices" is about their own account. The server says
 * which; the list has to pass that on.
 */
describe('ClientAuditReportList empty states', () => {
  beforeEach(() => {
    listMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('blames nothing when the provider has simply not shared an audit', async () => {
    listMock.mockResolvedValue(response());

    render(<ClientAuditReportList />);

    expect(
      await screen.findByText('Your provider has not shared a site audit with you yet.'),
    ).toBeTruthy();
  });

  it('explains the asset scope when that is what hid the audits', async () => {
    listMock.mockResolvedValue(response({ restrictedByAssetScope: true }));

    render(<ClientAuditReportList />);

    expect(
      await screen.findByText(/shown only to people who can see all of your devices/),
    ).toBeTruthy();
    // The misleading sentence must not be the one shown.
    expect(screen.queryByText('Your provider has not shared a site audit with you yet.')).toBeNull();
  });

  it('shows a shared audit rather than either empty state', async () => {
    listMock.mockResolvedValue(response({
      audits: [{
        audit_id: 'audit-1',
        location: 'Throne Room',
        started_at: '2026-11-02T10:00:00.000Z',
        completed_at: '2026-11-02T12:00:00.000Z',
        shared_at: '2026-11-03T09:00:00.000Z',
        expected_count: 3,
        present_count: 2,
        missing_count: 1,
        unexpected_count: 0,
      }],
      total: 1,
    }));

    render(<ClientAuditReportList />);

    expect(await screen.findByText('Throne Room')).toBeTruthy();
    expect(screen.queryByText(/shown only to people who can see all of your devices/)).toBeNull();
  });
});
