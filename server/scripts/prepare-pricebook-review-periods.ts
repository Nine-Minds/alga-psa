import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { syncRecurringServicePeriodsForContractLine } = require('../../packages/billing/src/actions/recurringServicePeriodSync.ts') as typeof import('../../packages/billing/src/actions/recurringServicePeriodSync.ts');

const tenant = process.env.PRICEBOOK_REVIEW_TENANT_ID ?? 'de3657aa-b0b5-43e7-806a-9ff0991432be';
const lineIds = [
  '7e64b2e8-0000-4000-8000-000000000301', // catalog-following Northfield
  '7e64b2e8-0000-4000-8000-000000000302', // custom-priced Ridgeview
];

await runWithTenant(tenant, async () => {
  const { knex } = await createTenantKnex(tenant);
  try {
    await knex.transaction(async (trx) => {
      for (const contractLineId of lineIds) {
        await syncRecurringServicePeriodsForContractLine(trx, {
          tenant,
          contractLineId,
          sourceRunPrefix: 'pricebook-review',
        });
      }
    });

    const rows = await tenantDb(knex, tenant).table('recurring_service_periods')
      .whereIn('obligation_id', lineIds)
      .whereNotIn('lifecycle_state', ['superseded', 'archived', 'skipped'])
      .orderBy('service_period_start')
      .select('obligation_id', 'service_period_start', 'service_period_end', 'lifecycle_state');
    const dateOnly = (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    for (const contractLineId of lineIds) {
      const ownRows = rows.filter((row: any) => String(row.obligation_id) === contractLineId);
      const startsBefore = ownRows.some((row: any) => dateOnly(row.service_period_start) < today);
      const startsOnOrAfter = ownRows.some((row: any) => dateOnly(row.service_period_start) >= today);
      if (!startsBefore || !startsOnOrAfter) {
        throw new Error(`Recurring-period materialization for ${contractLineId} did not produce both a started and a future period for ${today}. Found ${ownRows.length} active rows.`);
      }
    }
    console.log(JSON.stringify({ tenant, today, periods: rows.map((row: any) => ({
      contractLineId: row.obligation_id,
      start: dateOnly(row.service_period_start),
      end: dateOnly(row.service_period_end),
      state: row.lifecycle_state,
    })) }, null, 2));
  } finally {
    await knex.destroy();
  }
});
