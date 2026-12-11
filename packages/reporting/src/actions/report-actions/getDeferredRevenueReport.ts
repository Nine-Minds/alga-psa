'use server';

import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';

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
 * `reports.read` and `billing.read`, at or above the entry's tier. That entry also declares the report
 * `unrestricted-only`, so a client-restricted viewer is refused with the catalogued reason rather than
 * shown a liability total that silently covers only some of the clients it rolls up.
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
      return await buildDeferredRevenueReport(knex, tenant, validationResult.data.month);
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);
