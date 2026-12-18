import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

export async function seedDeferredRevenueFixtures(trx: Knex.Transaction, tenant: string): Promise<{
  clientAId: string;
  clientBId: string;
  contractLineBucketMonthlyId: string;
}> {
  const clientAId = uuidv4();
  const clientBId = uuidv4();
  const contractId = uuidv4();
  const lineMonthlyId = uuidv4();
  const lineRolloverId = uuidv4();
  const serviceId = uuidv4();
  const serviceTypeId = uuidv4();
  const bucketConfigMonthlyId = uuidv4();
  const bucketConfigRolloverId = uuidv4();
  const fixedConfigMonthlyId = uuidv4();
  const invoiceFeeId = uuidv4();
  const invoicePrepayId = uuidv4();
  const feeChargeId = uuidv4();
  const feeDetailId = uuidv4();
  const now = new Date().toISOString();

  await trx('tenants').insert({
    tenant: tenant,
    client_name: 'Deferred Revenue Integration',
    email: 'deferred-revenue@example.test',
    created_at: now,
    updated_at: now,
  });

  await trx('service_types').insert({
    id: serviceTypeId,
    tenant: tenant,
    name: 'Block Hours',
    standard_service_type_id: null,
    is_active: true,
    order_number: 1,
  });

  await trx('service_catalog').insert({
    service_id: serviceId,
    tenant: tenant,
    service_name: 'Engineering Block',
    description: 'Integration fixture',
    default_rate: 60000,
    billing_method: 'hourly',
    custom_service_type_id: serviceTypeId,
    item_kind: 'service',
    is_active: true,
    is_license: false,
  });

  for (const client of [
    { client_id: clientAId, client_name: 'Acme Corp' },
    { client_id: clientBId, client_name: 'Globex' },
  ]) {
    // write-admission: exempt — database test fixture, seeds a throwaway tenant and never runs in the product
    await trx('clients').insert({
      tenant: tenant,
      client_id: client.client_id,
      client_name: client.client_name,
      client_type: 'company',
      is_tax_exempt: false,
      billing_cycle: 'monthly',
      default_currency_code: 'USD',
      lifecycle_status: 'active',
      created_at: now,
      updated_at: now,
    });
  }

  await trx('contracts').insert({
    tenant: tenant,
    contract_id: contractId,
    contract_name: 'Support Contract',
    billing_frequency: 'monthly',
    status: 'active',
    is_template: false,
    currency_code: 'USD',
    is_system_managed_default: false,
    created_at: now,
    updated_at: now,
  });

  const insertLine = async (line: {
    contract_line_id: string;
    contract_line_name: string;
    contract_line_type: string;
    custom_rate?: number;
  }) => {
    await trx('contract_lines').insert({
      tenant: tenant,
      contract_line_id: line.contract_line_id,
      contract_line_name: line.contract_line_name,
      billing_frequency: 'monthly',
      contract_line_type: line.contract_line_type,
      is_active: true,
      is_template: false,
      billing_timing: 'arrears',
      display_order: 0,
      enable_proration: false,
      billing_cycle_alignment: 'start',
      cadence_owner: 'client',
      contract_id: contractId,
      custom_rate: line.custom_rate ?? null,
      created_at: now,
      updated_at: now,
    });
  };

  await insertLine({
    contract_line_id: lineMonthlyId,
    contract_line_name: 'Monthly Block Hours',
    contract_line_type: 'Bucket',
  });
  await insertLine({
    contract_line_id: lineRolloverId,
    contract_line_name: 'Rollover Block Hours',
    contract_line_type: 'Bucket',
    custom_rate: 60000, // configured-fee fallback path (no invoice)
  });

  // Bucket config for the monthly line (100h, no rollover) plus a Fixed
  // config carrying the billed base fee.
  await trx('contract_line_service_configuration').insert({
    config_id: bucketConfigMonthlyId,
    tenant: tenant,
    contract_line_id: lineMonthlyId,
    service_id: serviceId,
    configuration_type: 'Bucket',
    created_at: now,
    updated_at: now,
  });
  await trx('contract_line_service_bucket_config').insert({
    config_id: bucketConfigMonthlyId,
    tenant: tenant,
    total_minutes: 6000,
    billing_period: 'monthly',
    overage_rate: 20000,
    allow_rollover: false,
    created_at: now,
    updated_at: now,
  });
  await trx('contract_line_service_configuration').insert({
    config_id: fixedConfigMonthlyId,
    tenant: tenant,
    contract_line_id: lineMonthlyId,
    service_id: serviceId,
    configuration_type: 'Fixed',
    created_at: now,
    updated_at: now,
  });
  await trx('contract_line_service_fixed_config').insert({
    config_id: fixedConfigMonthlyId,
    tenant: tenant,
    base_rate: 100000,
    base_rate_basis: 'share',
    created_at: now,
    updated_at: now,
  });

  // Bucket config for the rollover line (50h, rollover allowed).
  await trx('contract_line_service_configuration').insert({
    config_id: bucketConfigRolloverId,
    tenant: tenant,
    contract_line_id: lineRolloverId,
    service_id: serviceId,
    configuration_type: 'Bucket',
    created_at: now,
    updated_at: now,
  });
  await trx('contract_line_service_bucket_config').insert({
    config_id: bucketConfigRolloverId,
    tenant: tenant,
    total_minutes: 3000,
    billing_period: 'monthly',
    overage_rate: 20000,
    allow_rollover: true,
    created_at: now,
    updated_at: now,
  });

  // Pool-keyed model (weighted-burn): seed single-member 1x pools so the
  // bucket_usage inserts below satisfy the new NOT NULL bucket_id.
  const poolTablesExist = await trx.schema.hasTable('contract_line_buckets').then(() => true).catch(() => false);
  if (poolTablesExist) {
    await trx('contract_line_buckets').insert([
      {
        tenant: tenant,
        bucket_id: bucketConfigMonthlyId,
        contract_line_id: lineMonthlyId,
        total_minutes: 6000,
        overage_rate: 20000,
        allow_rollover: false,
        billing_period: 'monthly',
        covers_all_services: false,
      },
      {
        tenant: tenant,
        bucket_id: bucketConfigRolloverId,
        contract_line_id: lineRolloverId,
        total_minutes: 3000,
        overage_rate: 20000,
        allow_rollover: true,
        billing_period: 'monthly',
        covers_all_services: false,
      },
    ]);
    await trx('contract_line_bucket_services').insert([
      {
        tenant: tenant,
        bucket_id: bucketConfigMonthlyId,
        contract_line_id: lineMonthlyId,
        service_id: serviceId,
        burn_multiplier: 1,
      },
      {
        tenant: tenant,
        bucket_id: bucketConfigRolloverId,
        contract_line_id: lineRolloverId,
        service_id: serviceId,
        burn_multiplier: 1,
      },
    ]);
  }

  // Finalized invoice billing the monthly line's Feb service period.
  await trx('invoices').insert({
    tenant: tenant,
    invoice_id: invoiceFeeId,
    client_id: clientAId,
    invoice_number: 'INV-FEE-001',
    invoice_date: '2026-02-01T00:00:00.000Z',
    due_date: '2026-03-01T00:00:00.000Z',
    subtotal: 100000,
    tax: 0,
    total_amount: 100000,
    status: 'sent',
    finalized_at: '2026-02-01T00:00:00.000Z',
    is_prepayment: false,
    is_manual: true,
    currency_code: 'USD',
    invoice_type: 'standard',
    credit_applied: 0,
  });
  await trx('invoice_charges').insert({
    tenant: tenant,
    item_id: feeChargeId,
    invoice_id: invoiceFeeId,
    service_id: serviceId,
    description: 'Monthly Block Hours',
    quantity: 1,
    unit_price: 100000,
    total_price: 100000,
    net_amount: 100000,
    tax_rate: 0,
    is_manual: true,
  });
  await trx('invoice_charge_details').insert({
    item_detail_id: feeDetailId,
    item_id: feeChargeId,
    tenant: tenant,
    service_id: serviceId,
    config_id: fixedConfigMonthlyId,
    quantity: 1,
    rate: 100000,
    service_period_start: '2026-02-01',
    service_period_end: '2026-02-28',
    billing_timing: 'arrears',
  });

  // Prepayment invoice for the credit.
  await trx('invoices').insert({
    tenant: tenant,
    invoice_id: invoicePrepayId,
    client_id: clientAId,
    invoice_number: 'INV-PP-001',
    invoice_date: '2026-01-05T00:00:00.000Z',
    due_date: '2026-01-05T00:00:00.000Z',
    subtotal: 5000,
    tax: 0,
    total_amount: 5000,
    status: 'sent',
    finalized_at: '2026-01-05T00:00:00.000Z',
    is_prepayment: true,
    is_manual: true,
    currency_code: 'USD',
    invoice_type: 'prepayment',
    credit_applied: 0,
  });

  // ── Credits ledger ─────────────────────────────────────────────────────
  const insertCreditTxn = async (over: {
    client_id: string;
    amount: number;
    type: string;
    created_at: string;
    invoice_id?: string;
    description?: string;
    related_transaction_id?: string;
  }) => {
    const [inserted] = await trx('transactions')
      .insert({
        tenant: tenant,
        client_id: over.client_id,
        amount: over.amount,
        type: over.type,
        created_at: over.created_at,
        status: 'completed',
        description: over.description ?? over.type,
        currency_code: 'USD',
        invoice_id: over.invoice_id ?? null,
        related_transaction_id: over.related_transaction_id ?? null,
      })
      .returning('transaction_id');
    return inserted.transaction_id;
  };

  // Prepayment credit: 5000 granted in Jan, backed by the prepayment invoice.
  const prepayTxnId = await insertCreditTxn({
    client_id: clientAId,
    amount: 5000,
    type: 'credit_issuance',
    created_at: '2026-01-05T10:00:00.000Z',
    invoice_id: invoicePrepayId,
    description: 'Credit issued from prepayment',
  });
  await trx('credit_tracking').insert({
    tenant: tenant,
    credit_id: uuidv4(),
    transaction_id: prepayTxnId,
    client_id: clientAId,
    amount: 5000,
    remaining_amount: 5000,
    created_at: '2026-01-05T10:00:00.000Z',
    is_expired: false,
    updated_at: now,
    currency_code: 'USD',
  });

  // Expired credit: 800 granted in Jan, expires in full in Feb.
  const expiredTxnId = await insertCreditTxn({
    client_id: clientAId,
    amount: 800,
    type: 'credit_issuance',
    created_at: '2026-01-10T10:00:00.000Z',
    description: 'Expiring grant',
  });
  await trx('credit_tracking').insert({
    tenant: tenant,
    credit_id: uuidv4(),
    transaction_id: expiredTxnId,
    client_id: clientAId,
    amount: 800,
    remaining_amount: 0,
    created_at: '2026-01-10T10:00:00.000Z',
    expiration_date: '2026-02-15T00:00:00.000Z',
    is_expired: true,
    updated_at: now,
    currency_code: 'USD',
  });
  await insertCreditTxn({
    client_id: clientAId,
    amount: -800,
    type: 'credit_expiration',
    created_at: '2026-02-20T10:00:00.000Z',
    description: 'Credit expired',
    related_transaction_id: expiredTxnId,
  });

  // Applied credit: 2000 of the prepayment applied to an invoice in Feb.
  await insertCreditTxn({
    client_id: clientAId,
    amount: -2000,
    type: 'credit_application',
    created_at: '2026-02-10T10:00:00.000Z',
    description: 'Applied credit to invoice',
  });
  await trx('credit_tracking')
    .where({ transaction_id: prepayTxnId })
    .update({ remaining_amount: 3000, updated_at: now });

  // ── Bucket usage ───────────────────────────────────────────────────────
  // Monthly line: Feb 1–28, 2000 of 6000 minutes burned (partial burn).
  await trx('bucket_usage').insert({
    tenant: tenant,
    usage_id: uuidv4(),
    bucket_id: bucketConfigMonthlyId,
    contract_line_id: lineMonthlyId,
    client_id: clientAId,
    service_catalog_id: serviceId,
    period_start: '2026-02-01 00:00:00+00',
    period_end: '2026-02-28 00:00:00+00',
    minutes_used: 2000,
    overage_minutes: 0,
    rolled_over_minutes: 0,
  });

  // Rollover line, spanning month boundaries: period 1 (Jan 15 – Feb 14)
  // burns 2400 of 3000 → carries 600 to period 2 (Feb 15 – Mar 14), which
  // burns 900 of (3000 + 600).
  await trx('bucket_usage').insert({
    tenant: tenant,
    usage_id: uuidv4(),
    bucket_id: bucketConfigRolloverId,
    contract_line_id: lineRolloverId,
    client_id: clientBId,
    service_catalog_id: serviceId,
    period_start: '2026-01-15 00:00:00+00',
    period_end: '2026-02-14 00:00:00+00',
    minutes_used: 2400,
    overage_minutes: 0,
    rolled_over_minutes: 0,
  });
  await trx('bucket_usage').insert({
    tenant: tenant,
    usage_id: uuidv4(),
    bucket_id: bucketConfigRolloverId,
    contract_line_id: lineRolloverId,
    client_id: clientBId,
    service_catalog_id: serviceId,
    period_start: '2026-02-15 00:00:00+00',
    period_end: '2026-03-14 00:00:00+00',
    minutes_used: 900,
    overage_minutes: 0,
    rolled_over_minutes: 600,
  });

  return { clientAId, clientBId, contractLineBucketMonthlyId: lineMonthlyId };
}
