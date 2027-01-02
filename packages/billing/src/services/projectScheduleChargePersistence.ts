import { Knex } from 'knex';
import { Temporal } from '@js-temporal/polyfill';
import { v4 as uuidv4 } from 'uuid';
import { advanceCatalogRateRevision, tenantDb } from '@alga-psa/db';
import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import type { IBillingCharge, IClient } from '@alga-psa/types';
import ProjectBillingScheduleEntry from '../models/projectBillingScheduleEntry';
import { deriveGeneratedChargeTaxTreatment, resolveGeneratedChargeTaxRegion } from './invoiceService';
import { resolveDelegatedChargeTaxPolicy } from './accountingSync/delegatedTaxPolicy';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';

/**
 * Persists approved project billing schedule entries as invoice charges and
 * marks each entry invoiced, inside the caller's invoice transaction.
 *
 * Internal helper for invoice generation. It lives outside the `'use server'`
 * actions module so it is not exposed as an unauthenticated server action;
 * callers must already have authorized the invoice operation.
 */
export async function persistProjectScheduleCharges(
  trx: Knex.Transaction,
  invoiceId: string,
  charges: IBillingCharge[],
  client: IClient,
  tenant: string,
  userId: string,
): Promise<number> {
  if (charges.length === 0) {
    return 0;
  }

  let subtotal = 0;
  const now = Temporal.Now.instant().toString();
  let exportServiceIds: Awaited<ReturnType<typeof ensureProjectScheduleExportServices>> | null = null;

  // Project schedule lines are generated, not manual: apply the same durable
  // delegated-tax intent so a mapped service with no internal rate is exported
  // for provider calculation instead of silently as NoTax.
  const invoiceTaxSource = await tenantDb(trx, tenant).table('invoices')
    .where({ invoice_id: invoiceId, tenant })
    .first('tax_source', 'tax_provider');
  const taxProviderInvoice = isTaxProviderInvoice(invoiceTaxSource);
  // Gated on the active adapter (Xero only): other providers keep main's rules.
  const { providerTaxesUnratedLines: projectProviderTaxesUnratedLines } =
    await resolveDelegatedChargeTaxPolicy(trx, tenant, invoiceTaxSource?.tax_source);

  for (const charge of charges) {
    const projectCharge = charge as IBillingCharge & {
      schedule_entry_id: string;
    };
    let itemId: string | null = null;
    if (charge.total !== 0 || (charge.tax_amount || 0) !== 0) {
      exportServiceIds ??= await ensureProjectScheduleExportServices(trx, tenant);
      itemId = uuidv4();
      const projectTaxTreatment = deriveGeneratedChargeTaxTreatment({
        providerTaxesUnratedLines: projectProviderTaxesUnratedLines,
        // Here the explicit flag is the billing configuration's own choice.
        taxProviderInvoice,
        isTaxable: charge.is_taxable,
        isDiscount: false,
        clientIsTaxExempt: Boolean((client as { is_tax_exempt?: boolean | null } | undefined)?.is_tax_exempt),
        explicitlyNonTaxable: charge.non_taxable_explicit,
      });
      const unit = resolveUnitOfMeasure({
        catalog: charge.unit_code ? { code: charge.unit_code, label: charge.unit_label } : null,
        fallback: charge.type === 'time' ? 'HUR' : 'C62',
      });
      await tenantDb(trx, tenant).table('invoice_charges').insert({
        item_id: itemId,
        invoice_id: invoiceId,
        service_id: charge.serviceId ?? exportServiceIds[charge.type as 'project_milestone' | 'project_deposit'],
        unit_code: unit.code,
        unit_label: unit.label,
        description: charge.serviceName,
        quantity: charge.quantity ?? 1,
        unit_price: charge.rate,
        net_amount: charge.total,
        tax_amount: charge.tax_amount || 0,
        tax_region: resolveGeneratedChargeTaxRegion({
          providerTaxesUnratedLines: projectProviderTaxesUnratedLines,
          chargeTaxRegion: charge.tax_region,
          client,
        }),
        tax_rate: charge.tax_rate || 0,
        total_price: charge.total + (charge.tax_amount || 0),
        is_manual: false,
        is_discount: false,
        is_taxable: projectProviderTaxesUnratedLines || taxProviderInvoice
          ? projectTaxTreatment === 'taxable'
          : (charge.is_taxable ?? false),
        tax_treatment: projectTaxTreatment,
        billing_profile_id: charge.billing_profile_id ?? null,
        billing_profile_source: charge.billing_profile_source ?? null,
        created_by: userId,
        created_at: now,
        tenant,
      });
    }

    const transitioned = await ProjectBillingScheduleEntry.transitionStatus(
      projectCharge.schedule_entry_id,
      'approved',
      'invoiced',
      {
        invoice_id: invoiceId,
        invoice_charge_id: itemId,
      },
      trx,
    );
    if (!transitioned) {
      throw new Error(
        `Project billing schedule entry ${projectCharge.schedule_entry_id} is no longer approved`,
      );
    }
    subtotal += charge.total;
  }

  return subtotal;
}

async function ensureProjectScheduleExportServices(
  trx: Knex.Transaction,
  tenant: string,
): Promise<Record<'project_milestone' | 'project_deposit', string>> {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`project-billing-export-services:${tenant}`]);
  const db = tenantDb(trx, tenant);
  let serviceType = await db.table('service_types')
    .where({ name: 'Project Billing' })
    .first('id');
  if (!serviceType) {
    const maxOrder = await db.table('service_types').max({ max_order: 'order_number' }).first();
    [serviceType] = await db.table('service_types').insert({
      id: uuidv4(),
      tenant,
      name: 'Project Billing',
      description: 'System services used to map project billing charges to accounting items',
      is_active: true,
      order_number: Number(maxOrder?.max_order ?? 0) + 1,
    }).returning('id');
  }

  const definitions = [
    {
      chargeType: 'project_milestone' as const,
      serviceName: 'Project Milestone',
      description: 'Project milestone billing charge',
    },
    {
      chargeType: 'project_deposit' as const,
      serviceName: 'Project Deposit',
      description: 'Project deposit billing charge',
    },
  ];
  const result = {} as Record<'project_milestone' | 'project_deposit', string>;
  for (const definition of definitions) {
    let service = await db.table('service_catalog')
      .where({
        service_name: definition.serviceName,
        item_kind: 'service',
        custom_service_type_id: serviceType.id,
      })
      .first('service_id');
    if (!service) {
      [service] = await db.table('service_catalog').insert({
        service_id: uuidv4(),
        tenant,
        service_name: definition.serviceName,
        description: definition.description,
        custom_service_type_id: serviceType.id,
        billing_method: 'fixed',
        default_rate: 0,
        unit_of_measure: 'Each',
        item_kind: 'service',
        is_active: true,
      }).returning('service_id');
      await advanceCatalogRateRevision(trx, tenant);
    }
    result[definition.chargeType] = String(service.service_id);
  }
  return result;
}
