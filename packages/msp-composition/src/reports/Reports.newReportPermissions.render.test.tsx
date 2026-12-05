// @vitest-environment jsdom

import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The three report cards added with AR aging, SLA breach rate and inventory
 * value are listed only for a reader holding ALL of each one's permissions.
 *
 * Hidden rather than shown locked: a tier badge tells a buyer what to upgrade
 * to, while "you may not see this report" is an answer about someone else's
 * data that the catalog has no reason to give.
 */

vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: (params?: { id?: string }) => ({
    automationIdProps: params?.id ? { id: params.id, 'data-automation-id': params.id } : {},
    updateMetadata: vi.fn(),
  }),
}));

vi.mock('next/link', () => ({
  default: ({ children, ...rest }: any) => <a {...rest}>{children}</a>,
}));

const stubT = (_key: string, options?: Record<string, any>) => {
  const template = options?.defaultValue ?? _key;
  if (typeof template !== 'string' || !options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: stubT }),
  useFormatters: () => ({ formatCalendarDate: (day: string) => day }),
}));

vi.mock('@alga-psa/ui/components/DateRangePicker', () => ({
  DateRangePicker: ({ id }: any) => <div id={id} />,
  formatLocalYMD: (date: Date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
}));

vi.mock('@alga-psa/reporting/actions/helpdeskReportActions', () => ({
  getEmployeeUtilizationReport: vi.fn(() => new Promise(() => {})),
  getEmailChannelHealthReport: vi.fn(() => new Promise(() => {})),
  getTeamPerformanceReport: vi.fn(() => new Promise(() => {})),
  getTicketAgingReport: vi.fn(() => new Promise(() => {})),
  getTicketWorkloadReport: vi.fn(() => new Promise(() => {})),
  getTimeUtilizationReport: vi.fn(() => new Promise(() => {})),
}));

vi.mock('@alga-psa/reporting/actions/projectReportActions', () => ({
  getProjectHoursReport: vi.fn(() => new Promise(() => {})),
}));

const { default: Reports } = await import('./Reports');

const ALL_GRANTED = {
  'reports.read': true,
  'billing.read': true,
  'ticket.read': true,
  'inventory.read': true,
};

function cardIds(permissions: Record<string, boolean>): Set<string> {
  const { container } = render(<Reports productCode="psa" tier="pro" permissions={permissions} />);
  const ids = new Set<string>();
  for (const node of container.querySelectorAll('[id^="reports-open-"], [id^="reports-view-"], [id^="reports-locked-"]')) {
    ids.add(node.id);
  }
  return ids;
}

afterEach(() => {
  cleanup();
});

describe('new report cards honour their permissions', () => {
  it('lists all three when every permission is granted, pointing at their own pages', () => {
    const { container } = render(<Reports productCode="psa" tier="pro" permissions={ALL_GRANTED} />);

    expect(container.querySelector('#reports-open-ar-aging')?.getAttribute('href'))
      .toBe('/msp/reports/ar-aging');
    expect(container.querySelector('#reports-open-sla-breach')?.getAttribute('href'))
      .toBe('/msp/reports/sla-breach');
    expect(container.querySelector('#reports-open-inventory-value')?.getAttribute('href'))
      .toBe('/msp/inventory/value');
  });

  it('hides a report when either of its permissions is missing', () => {
    expect(cardIds({ ...ALL_GRANTED, 'billing.read': false })).not.toContain('reports-open-ar-aging');
    expect(cardIds({ ...ALL_GRANTED, 'ticket.read': false })).not.toContain('reports-open-sla-breach');
    expect(cardIds({ ...ALL_GRANTED, 'inventory.read': false })).not.toContain('reports-open-inventory-value');

    // reports:read is the shared half of every rule, so losing it hides all three.
    const withoutReports = cardIds({ ...ALL_GRANTED, 'reports.read': false });
    expect(withoutReports).not.toContain('reports-open-ar-aging');
    expect(withoutReports).not.toContain('reports-open-sla-breach');
    expect(withoutReports).not.toContain('reports-open-inventory-value');
    // The reports that declare no permission rule are unaffected.
    expect(withoutReports).toContain('reports-view-ticket-workload');
  });

  it('hides them, rather than showing them locked, when no grants were resolved', () => {
    const ids = cardIds({});
    expect(ids).not.toContain('reports-open-ar-aging');
    expect(ids).not.toContain('reports-locked-ar-aging');
    expect(ids).not.toContain('reports-open-sla-breach');
    expect(ids).not.toContain('reports-open-inventory-value');
  });

  it('still applies the tier floor to a permitted report', () => {
    const { container } = render(<Reports productCode="psa" tier="solo" permissions={ALL_GRANTED} />);
    // AR aging and SLA breach are Pro; inventory value matches its Solo siblings.
    expect(container.querySelector('#reports-locked-ar-aging')).not.toBeNull();
    expect(container.querySelector('#reports-locked-sla-breach')).not.toBeNull();
    expect(container.querySelector('#reports-open-inventory-value')).not.toBeNull();
  });
});
