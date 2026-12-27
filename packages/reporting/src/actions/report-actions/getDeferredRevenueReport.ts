'use server';

import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';

import { clientScopedTenantDb } from '../../lib/reports/clientScope';
import { assertReportAccess } from '../../catalog/assertReportAccess';
import { reportingActionErrorFrom, type ReportingActionError } from './reportingActionErrors';
import { buildDeferredRevenueReport } from './deferred-revenue/compose';
import type { DeferredRevenueReport } from './deferred-revenue/types';
import { isValidMonth } from './deferred-revenue/month';

export type {
  DeferredRevenueReport,
  ClientRollforward,
  CurrencySection,
  CreditDetailRow,
  BucketDetailRow,
  HourBlockDetailRow,
  MovementColumns,
  FeeSource,
  CreditSourceKind,
} from './deferred-revenue/types';

const InputSchema = z.object({
  month: z.string().refine(isValidMonth, {
    message: 'month must be in YYYY-MM format',
  }),
});

export type GetDeferredRevenueReportInput = z.infer<typeof InputSchema>;

/**
 * Per-client × currency deferred-revenue / prepaid liability rollforward for
 * one calendar month, covering both client credit balances and unburned
 * prepaid bucket hours. Every number is derived live from the ledgers — no
 * snapshot tables.
 *
 * Enforced independently of the page, from the one catalog entry: internal users holding both
 * `reports:read`, `billing:read` and `time_entry:read` apply to the ledger and burn attribution.
 */
export const getDeferredRevenueReport = withAuth(
  async (
    user,
    { tenant },
    input: GetDeferredRevenueReportInput,
  ): Promise<DeferredRevenueReport | ReportingActionError> => {
    const validationResult = InputSchema.safeParse(input);
    if (!validationResult.success) {
      return reportingActionErrorFrom(validationResult.error)!;
    }

    try {
      const { knex } = await createTenantKnex();
      await assertReportAccess(user, tenant, 'deferred-revenue', knex);
      const scopedDb = await clientScopedTenantDb(knex, tenant, user, {
        reportId: 'deferred-revenue',
        dataResources: {
          clients: ['billing'],
          transactions: ['billing'],
          credit_tracking: ['billing'],
          bucket_usage: ['billing'],
          hour_blocks: ['billing'],
          invoices: ['billing'],
          time_entries: ['time_entry'],
        },
      });
      return await buildDeferredRevenueReport(knex, tenant, validationResult.data.month, scopedDb);
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);
