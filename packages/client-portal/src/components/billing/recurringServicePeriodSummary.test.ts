import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import { getRecurringServicePeriodSummary } from './recurringServicePeriodSummary';

const t = ((key: string) => `[${key}]`) as unknown as TFunction;

describe('recurringServicePeriodSummary', () => {
  it('T197: ordering and aggregation of multi-period recurring charges stay stable for invoice-view summaries', () => {
    const summary = getRecurringServicePeriodSummary(
      {
        service_period_start: null,
        service_period_end: null,
        invoice_charges: [
          {
            item_id: 'charge-1',
            recurring_detail_periods: [
              {
                service_period_start: '2026-02-01',
                service_period_end: '2026-03-01',
              },
              {
                service_period_start: '2026-01-01',
                service_period_end: '2026-02-01',
              },
            ],
          },
          {
            item_id: 'charge-2',
            service_period_start: '2026-03-01',
            service_period_end: '2026-04-01',
          },
          {
            item_id: 'charge-3',
            recurring_detail_periods: [
              {
                service_period_start: '2026-01-01',
                service_period_end: '2026-02-01',
              },
            ],
          },
        ] as any,
      },
      (date) => String(date),
      t,
    );

    expect(summary).toBe(
      '2026-01-01 - 2026-02-01; 2026-02-01 - 2026-03-01; 2026-03-01 - 2026-04-01',
    );
  });

  it('names a missing bound through a translation key', () => {
    const summaryOf = (service_period_start: string | null, service_period_end: string | null) =>
      getRecurringServicePeriodSummary({ service_period_start, service_period_end, invoice_charges: [] } as any, String, t);

    expect(summaryOf(null, '2026-02-01')).toBe('[dates.unknownStart] - 2026-02-01');
    expect(summaryOf('2026-01-01', null)).toBe('2026-01-01 - [dates.unknownEnd]');
  });
});
