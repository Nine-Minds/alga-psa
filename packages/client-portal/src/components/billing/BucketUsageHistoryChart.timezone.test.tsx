/**
 * @vitest-environment jsdom
 */
// Pinned west of UTC before any Date or Intl formatter exists: the bug this
// covers is a bucket period_start of 2026-11-01 (a PostgreSQL date) labelled
// 10/31 in America/New_York, because the old hand-rolled label read the
// date-only string as midnight UTC and then printed the local day.
process.env.TZ = 'America/New_York';

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DateFormatProvider } from '@alga-psa/ui/lib';
import BucketUsageHistoryChart from './BucketUsageHistoryChart';

// The real useFormatters stays: it is what reads the country out of
// DateFormatProvider.
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>()),
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string } & Record<string, unknown>) =>
      options?.defaultValue ?? key,
  }),
}));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: any) => <div>{children}</div>,
}));

const history = [
  { period_start: '2026-11-01', period_end: '2026-11-30', percentage_used: 40, hours_used: 4, hours_total: 10 },
  { period_start: '2026-12-01', period_end: '2026-12-31', percentage_used: 60, hours_used: 6, hours_total: 10 },
];

afterEach(() => cleanup());

describe('BucketUsageHistoryChart labels (TZ=America/New_York)', () => {
  it('runs west of UTC, where a midnight-UTC instant is the previous local day', () => {
    expect(new Date('2026-11-01T00:00:00Z').getDate()).toBe(31);
  });

  it('keeps the stored day and writes day+month in the country order', () => {
    render(
      <DateFormatProvider countryCode="GB">
        <BucketUsageHistoryChart serviceName="Support block" historyData={history} />
      </DateFormatProvider>,
    );

    expect(screen.getByText('01/11')).toBeInTheDocument();
    expect(screen.getByText('01/12')).toBeInTheDocument();
    // Neither the previous local day nor a month-first label.
    expect(screen.queryByText('10/31')).toBeNull();
    expect(screen.queryByText('11/01')).toBeNull();
  });

  it('keeps the short label month first for a month-first country', () => {
    render(
      <DateFormatProvider countryCode="US">
        <BucketUsageHistoryChart serviceName="Support block" historyData={history} />
      </DateFormatProvider>,
    );

    expect(screen.getByText('11/01')).toBeInTheDocument();
    expect(screen.queryByText('10/31')).toBeNull();
  });
});
