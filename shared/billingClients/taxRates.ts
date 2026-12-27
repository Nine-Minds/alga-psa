import { normalizeTaxCapAmount } from './taxCapAmount';
import { assertMspResourcePermission } from '@alga-psa/authorization/rbac';
import { isSupportedCurrency } from '@alga-psa/core';
import { assertPsaOnlyTenantAccess } from '../services/productAccessGuard';
import { lockTaxRegionRow } from './defaultTaxRate';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { v4 as uuid4 } from 'uuid';
import type { ITaxRate, ITaxRegion, ISO8601String, IUser } from '@alga-psa/types';

export async function validateTaxRateDateRange(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  regionCode: string,
  startDate: ISO8601String,
  endDate: ISO8601String | null,
  excludeTaxRateId?: string
): Promise<void> {
  const query = tenantDb(knexOrTrx, tenant).table('tax_rates')
    .where({
      region_code: regionCode,
    })
    .andWhere(function () {
      this.whereNull('end_date').orWhere('end_date', '>', startDate);
    });
  if (endDate) query.andWhere('start_date', '<', endDate);

  if (excludeTaxRateId) {
    query.andWhereNot('tax_rate_id', excludeTaxRateId);
  }

  const overlappingRates = await query;
  if (overlappingRates.length > 0) {
    throw new Error(`Tax rate date range overlaps with existing rate(s) in region ${regionCode}`);
  }
}

export async function getTaxRates(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<ITaxRate[]> {
  return tenantDb(knexOrTrx, tenant).table<ITaxRate>('tax_rates').select('*');
}

export async function addTaxRate(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  taxRateData: Omit<ITaxRate, 'tax_rate_id'>
): Promise<ITaxRate> {
  await assertMspResourcePermission(user, tenant, 'tax_configuration', 'create', 'Permission denied: Cannot create tax rates', trx);
  await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: user.user_id }, 'billing_actions');
  if (!taxRateData.region_code) {
    throw new Error('Region is required');
  }

  const start = new Date(taxRateData.start_date).getTime();
  const end = taxRateData.end_date ? new Date(taxRateData.end_date).getTime() : null;
  if (!Number.isFinite(start) || (end !== null && (!Number.isFinite(end) || end <= start))) {
    throw new Error('Tax rate dates must define a valid date range.');
  }
  const percentage = Number(taxRateData.tax_percentage);
  if (taxRateData.tax_percentage == null || !Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
    throw new Error('Tax rate percentage must be between 0 and 100.');
  }
  const cap_amount = normalizeTaxCapAmount(taxRateData.cap_amount);
  const currency_code = taxRateData.currency_code ?? null;
  if (currency_code !== null && !isSupportedCurrency(currency_code)) {
    throw new Error('Tax rate currency is unsupported.');
  }
  if (cap_amount !== null && currency_code === null) {
    throw new Error('Tax rate cap requires an explicit currency.');
  }

  await lockTaxRegionRow(trx, tenant, taxRateData.region_code);
  await validateTaxRateDateRange(trx, tenant, taxRateData.region_code, taxRateData.start_date, taxRateData.end_date ?? null);
  const [rate] = await tenantDb(trx, tenant).table<ITaxRate>('tax_rates')
    .insert({ ...taxRateData, cap_amount, currency_code, tax_rate_id: uuid4(), tenant })
    .returning('*');
  return { ...rate, cap_amount: normalizeTaxCapAmount(rate.cap_amount), currency_code: rate.currency_code ?? null };
}

export async function getActiveTaxRegions(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<Pick<ITaxRegion, 'region_code' | 'region_name'>[]> {
  return tenantDb(knexOrTrx, tenant).table<ITaxRegion>('tax_regions')
    .select('region_code', 'region_name')
    .where('is_active', true)
    .orderBy('region_name', 'asc');
}
