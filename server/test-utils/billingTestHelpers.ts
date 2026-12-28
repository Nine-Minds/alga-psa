import { randomUUID as uuidv4 } from 'node:crypto';
// The query facade is independent of connection/auth/secret initialization.
// Import it directly so standalone browser fixture setup needs only Knex.
import { tenantDb } from '../../packages/db/src/lib/tenantDb';
import type { CadenceOwner } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { TestContext } from './testContext';
import type { IInvoiceGenerationRequestOptions } from '@alga-psa/billing/actions/invoiceGeneration';
import type { InvoiceGenerationActionError } from '@alga-psa/billing/actions/invoiceGenerationActionErrors';
import type { InvoiceViewModel } from '@alga-psa/types';

// Browser fixtures can reuse billing setup without constructing a Vitest lifecycle.
export type BillingFixtureContext = Pick<TestContext, 'db' | 'tenantId' | 'clientId' | 'createEntity'>;

interface SetupTaxOptions {
  regionCode?: string;
  regionName?: string;
  taxPercentage?: number;
  startDate?: string;
  description?: string;
  clientId?: string;
}

interface AssignServiceTaxRateOptions {
  onlyUnset?: boolean;
}

let clientTaxSettingsColumnsCache: Record<string, unknown> | null | undefined;
let clientTaxRatesColumnsCache: Record<string, unknown> | null | undefined;
const serviceTypeCache = new Map<string, string>();
const debugFlags = {
  createServiceLogCount: 0
};

function tenantTable<Row extends object = Record<string, unknown>>(
  context: BillingFixtureContext,
  tableExpression: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(context.db, context.tenantId).table<Row>(tableExpression);
}

function dynamicTenantTable<Row extends object = Record<string, unknown>>(
  context: BillingFixtureContext,
  tableExpression: string,
  tenantColumn: string,
  reason: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(context.db, context.tenantId)
    .unscoped<Row>(tableExpression, reason)
    .where(tenantColumn, context.tenantId);
}

/**
 * Clears the service type cache. Useful when tests reset their context/tenant
 * and need to ensure stale service type IDs aren't reused.
 */
export function clearServiceTypeCache(): void {
  serviceTypeCache.clear();
}

interface BillingSettingsOptions {
  zeroDollarInvoiceHandling?: 'normal' | 'finalized';
  suppressZeroDollarInvoices?: boolean;
  enableCreditExpiration?: boolean;
  creditExpirationDays?: number;
  creditExpirationNotificationDays?: number[];
}

export async function setupClientTaxConfiguration(
  context: BillingFixtureContext,
  options: SetupTaxOptions = {}
): Promise<string> {
  const {
    regionCode = 'US-NY',
    regionName = 'Default Region',
    taxPercentage,
    startDate = '2025-01-01T00:00:00.000Z',
    description = `${regionCode} Tax`
  } = options;

  const targetClientId = options.clientId ?? context.clientId;

  const existingActiveRate = await tenantTable(context, 'tax_rates')
    .where({ region_code: regionCode, is_active: true })
    .orderBy('start_date', 'desc')
    .first<{ tax_rate_id: string; tax_percentage?: number }>();

  const shouldCreateNewRate = typeof taxPercentage === 'number';

  const taxRateId = shouldCreateNewRate ? uuidv4() : existingActiveRate?.tax_rate_id ?? uuidv4();

  if (shouldCreateNewRate) {
    // Deactivate any existing tax rates for this region within the tenant so the new rate becomes authoritative
    await tenantTable(context, 'tax_rates')
      .where({ region_code: regionCode })
      .update({ is_active: false });
  }

  await tenantTable(context, 'tax_regions')
    .insert({
      tenant: context.tenantId,
      region_code: regionCode,
      region_name: regionName,
      is_active: true
    })
    .onConflict(['tenant', 'region_code'])
    .ignore();

  if (shouldCreateNewRate || !existingActiveRate) {
    try {
      await tenantTable(context, 'tax_rates')
        .insert({
          tax_rate_id: taxRateId,
          tenant: context.tenantId,
          region_code: regionCode,
          tax_percentage: shouldCreateNewRate
            ? taxPercentage
            : existingActiveRate?.tax_percentage ?? 8.875,
          description,
          start_date: startDate,
          is_active: true
        });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('duplicate') && !(error as { code?: string }).code?.includes('23505')) {
        throw error;
      }
    }
  }

  await upsertClientTaxSettings(context, taxRateId, targetClientId);
  await upsertClientDefaultTaxRate(context, taxRateId, targetClientId);
  await assignServiceTaxRate(context, '*', regionCode, { onlyUnset: true });

  return taxRateId;
}

export async function assignServiceTaxRate(
  context: BillingFixtureContext,
  serviceId: string | '*',
  region: string,
  options: AssignServiceTaxRateOptions = {}
): Promise<void> {
  const taxRate = await tenantTable(context, 'tax_rates')
    .where({ region_code: region })
    .orderBy('start_date', 'desc')
    .first<{ tax_rate_id: string }>();

  if (!taxRate) {
    return;
  }

  const query = tenantTable(context, 'service_catalog');

  if (serviceId !== '*') {
    query.andWhere({ service_id: serviceId });
  }

  if (options.onlyUnset) {
    query.whereNull('tax_rate_id');
  }

  await query.update({ tax_rate_id: taxRate.tax_rate_id });
}

async function upsertClientTaxSettings(
  context: BillingFixtureContext,
  taxRateId: string,
  clientId: string
): Promise<void> {
  try {
    if (clientTaxSettingsColumnsCache === undefined) {
      clientTaxSettingsColumnsCache = await context.db('client_tax_settings').columnInfo();
    }
  } catch (error) {
    clientTaxSettingsColumnsCache = null;
  }

  if (!clientTaxSettingsColumnsCache || Object.keys(clientTaxSettingsColumnsCache).length === 0) {
    return;
  }

  const clientExists = await tenantTable(context, 'clients')
    .where({ client_id: clientId })
    .first();

  if (!clientExists) {
    return;
  }

  const baseData: Record<string, unknown> = {
    tenant: context.tenantId,
    client_id: clientId,
    is_reverse_charge_applicable: false
  };

  if ('tax_rate_id' in clientTaxSettingsColumnsCache) {
    baseData.tax_rate_id = taxRateId;
  }

  // Since S7 the table is keyed per billing profile, so the conflict target is
  // (tenant, client_id, billing_profile_id). Fixtures seed the client's default
  // profile's row, which is the one the pre-S7 schema held.
  const conflictColumns = ['tenant', 'client_id'];
  if ('billing_profile_id' in clientTaxSettingsColumnsCache) {
    const defaultProfile = await tenantTable(context, 'client_billing_profiles')
      .where({ client_id: clientId, is_default: true })
      .first('billing_profile_id');
    if (!defaultProfile) {
      return;
    }
    baseData.billing_profile_id = defaultProfile.billing_profile_id;
    conflictColumns.push('billing_profile_id');
  }

  await tenantTable(context, 'client_tax_settings')
    .insert(baseData)
    .onConflict(conflictColumns)
    .merge(baseData);
}

async function upsertClientDefaultTaxRate(
  context: BillingFixtureContext,
  taxRateId: string,
  clientId: string
): Promise<void> {
  try {
    if (clientTaxRatesColumnsCache === undefined) {
      clientTaxRatesColumnsCache = await context.db('client_tax_rates').columnInfo();
    }
  } catch (error) {
    clientTaxRatesColumnsCache = null;
  }

  if (!clientTaxRatesColumnsCache || Object.keys(clientTaxRatesColumnsCache).length === 0) {
    return;
  }

  const clientExists = await tenantTable(context, 'clients')
    .where({ client_id: clientId })
    .first();

  if (!clientExists) {
    return;
  }

  if ('is_default' in clientTaxRatesColumnsCache) {
    await tenantTable(context, 'client_tax_rates')
      .where({ client_id: clientId })
      .update({ is_default: false });
  }

  const rateData: Record<string, unknown> = {
    tenant: context.tenantId,
    client_id: clientId,
    tax_rate_id: taxRateId
  };

  if ('is_default' in clientTaxRatesColumnsCache) {
    rateData.is_default = true;
  }

  if ('location_id' in clientTaxRatesColumnsCache) {
    rateData.location_id = null;
  }

  const existingRate = await tenantTable(context, 'client_tax_rates')
    .where({
      client_id: clientId,
      tax_rate_id: taxRateId
    })
    .first<{ client_tax_rates_id: string }>();

  if (existingRate) {
    await tenantTable(context, 'client_tax_rates')
      .where({
        client_tax_rates_id: existingRate.client_tax_rates_id
      })
      .update({
        ...rateData,
        updated_at: context.db.fn.now()
      });
  } else {
    await tenantTable(context, 'client_tax_rates').insert({
      ...rateData,
      created_at: context.db.fn.now(),
      updated_at: context.db.fn.now()
    });
  }
}

interface CreateServiceOptions {
  service_id?: string;
  service_name?: string;
  billing_method?: 'fixed' | 'hourly' | 'usage' | 'time';
  default_rate?: number;
  unit_of_measure?: string;
  description?: string | null;
  category_id?: string | null;
  custom_service_type_id?: string;
  tax_region?: string;
  tax_rate_id?: string | null;
  currency_code?: string;
  seedServicePrice?: boolean;
  /** Effective date for the seeded `service_prices` row. Defaults to the epoch. */
  effective_date?: string;
}

interface CreateFixedPlanOptions {
  planId?: string;
  clientBillingPlanId?: string;
  contractId?: string;
  clientContractId?: string;
  planName?: string;
  billingFrequency?: 'monthly' | 'annual';
  baseRateCents?: number;
  detailBaseRateCents?: number;
  quantity?: number;
  startDate?: string;
  endDate?: string | null;
  billingTiming?: 'arrears' | 'advance';
  cadenceOwner?: CadenceOwner;
  enableProration?: boolean;
  billingCycleAlignment?: 'start' | 'end' | 'prorated';
  clientId?: string;
  customRateCents?: number | null;
  contractHeaderIsActive?: boolean;
  contractHeaderStatus?: string;
  assignmentIsActive?: boolean;
  assignmentStatus?: string;
  assignmentPoRequired?: boolean;
  assignmentPoNumber?: string | null;
  assignmentPoAmount?: number | null;
  clientContractLineIsActive?: boolean;
  ensureBillingEmail?: boolean;
  materializeServicePeriods?: boolean;
}

interface AssignContractLineOptions {
  clientId?: string;
  contractId?: string;
  clientContractId?: string;
  clientContractLineId?: string;
  contractName?: string;
  billingFrequency?: string;
  startDate?: string;
  endDate?: string | null;
  isActive?: boolean;
  contractHeaderIsActive?: boolean;
  contractHeaderStatus?: string;
  assignmentStatus?: string;
  materializeServicePeriods?: boolean;
}

interface AddServiceToPlanOptions {
  quantity?: number;
  detailBaseRateCents?: number;
}

interface CreateBucketOverlayOptions {
  configId?: string;
  serviceId?: string;
  totalMinutes?: number;
  totalHours?: number;
  overageRateCents?: number;
  allowRollover?: boolean;
  billingPeriod?: string;
}

interface CreateBucketUsageOptions {
  usageId?: string;
  planId?: string;
  contractLineId?: string;
  serviceId: string;
  clientId: string;
  /** Pool id (bucket_id) under the weighted-burn model; used when the column exists. */
  bucketId?: string;
  periodStart: string;
  periodEnd: string;
  minutesUsed: number;
  overageMinutes?: number;
  rolledOverMinutes?: number;
}

interface DirectConcurrentAssignmentSeedOptions {
  contractId?: string;
  clientContractId?: string;
  clientId?: string;
  contractName?: string;
  contractHeaderIsActive?: boolean;
  contractHeaderStatus?: string;
  assignmentIsActive?: boolean;
  assignmentStatus?: string;
  startDate?: string;
  endDate?: string | null;
}

async function ensureServiceType(
  context: BillingFixtureContext,
  billingMethod: 'fixed' | 'hourly' | 'usage' = 'fixed'
): Promise<string> {
  const cacheKey = `${context.tenantId}:${billingMethod}`;
  if (serviceTypeCache.has(cacheKey)) {
    return serviceTypeCache.get(cacheKey)!;
  }

  const columns = await tenantTable(context, 'service_types').columnInfo();
  const tenantColumn = columns.tenant ? 'tenant' : columns.tenant_id ? 'tenant_id' : null;
  // Newer schemas dropped billing_method from service_types; key off the
  // generated name instead so the helper works on both shapes.
  const hasBillingMethodColumn = 'billing_method' in columns;

  if (!tenantColumn) {
    throw new Error('Unable to determine tenant column for service_types table');
  }

  const typeName =
    billingMethod === 'fixed'
      ? 'Fixed Service Type'
      : billingMethod === 'hourly'
        ? 'Hourly Service Type'
        : 'Usage Service Type';

  const serviceTypes = () => dynamicTenantTable(
    context,
    'service_types',
    tenantColumn,
    'billing test helper supports service_types schemas with tenant or tenant_id'
  );

  const existingType = await serviceTypes()
    .where(
      hasBillingMethodColumn
        ? { billing_method: billingMethod }
        : { name: typeName }
    )
    .first<{ id: string }>('id');

  if (existingType?.id) {
    serviceTypeCache.set(cacheKey, existingType.id);
    return existingType.id;
  }

  const typeId = uuidv4();
  const typeData: Record<string, unknown> = {
    id: typeId,
    name: typeName,
    is_active: true,
    description: 'Auto-generated service type for invoice tests',
    [tenantColumn]: context.tenantId
  };

  if (hasBillingMethodColumn) {
    typeData.billing_method = billingMethod;
  }

  // Leave order_number null to avoid collisions with unique constraints in legacy schemas.

  await serviceTypes().insert(typeData);
  if (process.env.DEBUG_SERVICE_TYPES === 'true' && debugFlags.createServiceLogCount < 5) {
    const row = await serviceTypes().where({ id: typeId }).first();
    console.log('Inserted service_type row', row);
  }
  serviceTypeCache.set(cacheKey, typeId);
  return typeId;
}

async function getStandardServiceTypeId(
  context: BillingFixtureContext,
  billingMethod: 'fixed' | 'hourly' | 'usage'
): Promise<string | null> {
  const hasTable = await context.db.schema.hasTable('standard_service_types');
  if (!hasTable) {
    return null;
  }

  try {
    const columns = await context.db('standard_service_types').columnInfo();
    const tenantColumn = columns.tenant ? 'tenant' : columns.tenant_id ? 'tenant_id' : null;
    const hasBillingMethodColumn = 'billing_method' in columns;

    let query = tenantColumn
      ? dynamicTenantTable(
        context,
        'standard_service_types',
        tenantColumn,
        'billing test helper supports tenant-scoped standard_service_types on legacy schemas'
      )
      : context.db('standard_service_types');
    if (hasBillingMethodColumn) {
      query = query.where({ billing_method: billingMethod });
    }

    // `query` is a union of tenant-scoped and plain Knex builders; their
    // generic `select` overloads do not intersect cleanly even though both
    // support this projection at runtime.
    const record = (await (query as Knex.QueryBuilder)
      .select('id')
      .first()) as { id: string } | undefined;
    if (record?.id) {
      return record.id as string;
    }

    const fallback = await context.db('standard_service_types').first('id');
    return (fallback?.id as string) ?? null;
  } catch {
    return null;
  }
}

export async function createTestService(
  context: BillingFixtureContext,
  overrides: CreateServiceOptions = {}
): Promise<string> {
  const serviceId = overrides.service_id ?? uuidv4();
  const billingMethod = overrides.billing_method ?? 'fixed';
  const normalizedBillingMethod = billingMethod === 'time' ? 'hourly' : billingMethod;
  const cacheKey = `${context.tenantId}:${normalizedBillingMethod}`;
  let serviceTypeId: string | null = overrides.custom_service_type_id ?? null;

  if (!serviceTypeId) {
    try {
      serviceTypeId = await ensureServiceType(context, normalizedBillingMethod);
    } catch (error) {
      // If service types aren't available in this schema iteration, fall back to null.
      serviceTypeId = null;
    }
  }

  const serviceCatalogColumns = await tenantTable(context, 'service_catalog').columnInfo();

  const hasCustomServiceTypeColumn = 'custom_service_type_id' in serviceCatalogColumns;
  const hasStandardServiceTypeColumn = 'standard_service_type_id' in serviceCatalogColumns;

  let resolvedCustomServiceTypeId: string | null = serviceTypeId;
  if (hasCustomServiceTypeColumn && resolvedCustomServiceTypeId) {
    const typeExists = await tenantTable(context, 'service_types')
      .where({ id: resolvedCustomServiceTypeId })
      .first('id')
      .catch(() => null);

    if (!typeExists) {
      serviceTypeCache.delete(cacheKey);
      resolvedCustomServiceTypeId = await ensureServiceType(context, normalizedBillingMethod);
    }
  }

  let resolvedStandardServiceTypeId: string | null = null;
  if (hasStandardServiceTypeColumn) {
    resolvedStandardServiceTypeId = await getStandardServiceTypeId(context, normalizedBillingMethod);
  }

  if (process.env.DEBUG_SERVICE_TYPES === 'true' && debugFlags.createServiceLogCount < 5) {
    const hasServiceTypesTable = await context.db.schema.hasTable('service_types');
    const serviceTypesColumns = hasServiceTypesTable ? await tenantTable(context, 'service_types').columnInfo() : null;
    const hasStandardTable = await context.db.schema.hasTable('standard_service_types');
    const standardColumns = hasStandardTable ? await context.db('standard_service_types').columnInfo() : null;
    console.log('service_catalog columns', serviceCatalogColumns);
    console.log('service_types columns', serviceTypesColumns);
    console.log('standard_service_types columns', standardColumns);
    console.log('resolved custom serviceTypeId', resolvedCustomServiceTypeId);
    console.log('resolved standard serviceTypeId', resolvedStandardServiceTypeId);
    debugFlags.createServiceLogCount += 1;
  }

  const serviceData: Record<string, unknown> = {
    service_id: serviceId,
    tenant: context.tenantId,
    service_name: overrides.service_name ?? 'Test Service',
    billing_method: normalizedBillingMethod,
    default_rate: overrides.default_rate ?? 1000,
    unit_of_measure: overrides.unit_of_measure ?? 'each',
    description: overrides.description ?? 'Test Service Description',
    category_id: overrides.category_id ?? null,
    tax_rate_id: overrides.tax_rate_id ?? null
  };

  if (hasCustomServiceTypeColumn) {
    serviceData.custom_service_type_id = resolvedCustomServiceTypeId;
  }

  if (hasStandardServiceTypeColumn) {
    serviceData.standard_service_type_id = resolvedStandardServiceTypeId;
  }

  await tenantTable(context, 'service_catalog').insert(serviceData);

  // Rate resolution reads currency-tagged service_prices, never the legacy
  // currency-untagged service_catalog.default_rate.
  if ((overrides.seedServicePrice ?? true) && await context.db.schema.hasTable('service_prices')) {
    const rate = overrides.default_rate ?? 1000;
    // `service_prices` is effective-dated (0630): the unique key widened to
    // include `effective_date`. Seed the epoch row so it is simultaneously
    // "the row" and "the row effective now" for callers that do not care.
    const hasEffectiveDate = await context.db.schema.hasColumn('service_prices', 'effective_date');
    const priceRow: Record<string, unknown> = {
      tenant: context.tenantId,
      service_id: serviceId,
      currency_code: overrides.currency_code ?? 'USD',
      rate,
    };
    if (hasEffectiveDate) {
      priceRow.effective_date = overrides.effective_date ?? '1970-01-01';
    }
    await tenantTable(context, 'service_prices')
      .insert(priceRow)
      .onConflict(
        hasEffectiveDate
          ? ['tenant', 'service_id', 'currency_code', 'effective_date']
          : ['tenant', 'service_id', 'currency_code'],
      )
      .merge({ rate });
  }

  if (overrides.tax_region) {
    await assignServiceTaxRate(context, serviceId, overrides.tax_region);
  }

  return serviceId;
}

/**
 * Set a contract line's rate provenance (and stored rate) directly.
 *
 * Enforces the CHECK invariants the migration imposes: `inherited` clears the
 * rate, `custom` / `unreviewed` require a non-null rate.
 */
export async function setLineProvenance(
  context: BillingFixtureContext,
  contractLineId: string,
  provenance: 'custom' | 'inherited' | 'unreviewed',
  rateCents?: number | null,
): Promise<void> {
  if (provenance === 'inherited') {
    await tenantTable(context, 'contract_lines')
      .where({ contract_line_id: contractLineId })
      .update({ rate_provenance: 'inherited', custom_rate: null });
    return;
  }

  if (rateCents === undefined || rateCents === null) {
    throw new Error(
      `setLineProvenance: rateCents is required for provenance "${provenance}"`,
    );
  }

  await tenantTable(context, 'contract_lines')
    .where({ contract_line_id: contractLineId })
    .update({ rate_provenance: provenance, custom_rate: rateCents });
}

/**
 * Upsert a catalog price (`service_prices`) for a service, optionally at a
 * future effective date. Mirrors the app's effective-dated catalog write.
 */
export async function updateCatalogPrice(
  context: BillingFixtureContext,
  serviceId: string,
  options: { rateCents: number; currency?: string; effectiveDate?: string },
): Promise<void> {
  const hasEffectiveDate = await context.db.schema.hasColumn(
    'service_prices',
    'effective_date',
  );
  const row: Record<string, unknown> = {
    tenant: context.tenantId,
    service_id: serviceId,
    currency_code: options.currency ?? 'USD',
    rate: options.rateCents,
  };
  if (hasEffectiveDate) {
    row.effective_date = options.effectiveDate ?? '1970-01-01';
  }

  await tenantTable(context, 'service_prices')
    .insert(row)
    .onConflict(
      hasEffectiveDate
        ? ['tenant', 'service_id', 'currency_code', 'effective_date']
        : ['tenant', 'service_id', 'currency_code'],
    )
    .merge({ rate: options.rateCents });
}

export async function createFixedPlanAssignment(
  context: BillingFixtureContext,
  serviceId: string,
  options: CreateFixedPlanOptions = {}
): Promise<{ planId: string; clientBillingPlanId: string; contractLineId: string; clientContractLineId: string; contractId: string; clientContractId: string }> {
  const contractLineId = options.planId ?? uuidv4();
  const clientContractLineId = options.clientBillingPlanId ?? uuidv4();
  const legacyPlanId = contractLineId;
  const legacyClientPlanId = clientContractLineId;
  const contractId = options.contractId ?? uuidv4();
  const clientContractId = options.clientContractId ?? uuidv4();
  const configId = uuidv4();
  const baseRateCents = options.baseRateCents ?? 1000;
  const detailBaseRateCents = options.detailBaseRateCents ?? baseRateCents;
  const enableProration = options.enableProration ?? false;
  const billingCycleAlignment: 'start' | 'end' | 'prorated' = options.billingCycleAlignment ?? 'start';
  const quantity = options.quantity ?? 1;
  const planName = options.planName ?? 'Test Plan';
  const billingFrequency = options.billingFrequency ?? 'monthly';
  const targetClientId = options.clientId ?? context.clientId;
  const billingTiming: 'arrears' | 'advance' = options.billingTiming ?? 'arrears';
  const cadenceOwner: CadenceOwner = options.cadenceOwner ?? 'client';
  const contractHeaderIsActive = options.contractHeaderIsActive ?? true;
  const contractHeaderStatus = options.contractHeaderStatus ?? 'Active';
  const assignmentIsActive = options.assignmentIsActive ?? true;
  const assignmentStatus = options.assignmentStatus ?? 'pending';
  const assignmentPoRequired = options.assignmentPoRequired ?? false;
  const assignmentPoNumber = options.assignmentPoNumber ?? null;
  const assignmentPoAmount = options.assignmentPoAmount ?? null;
  const clientContractLineIsActive = options.clientContractLineIsActive ?? true;

  if (await context.db.schema.hasTable('contracts')) {
    const contractColumns = await context.db('contracts').columnInfo();
    const contractData: Record<string, unknown> = {
      tenant: context.tenantId,
      contract_id: contractId,
      contract_name: planName,
      contract_description: `${planName} fixture`,
      billing_frequency: billingFrequency,
      is_active: contractHeaderIsActive,
      status: contractHeaderStatus,
      is_template: false,
      currency_code: 'USD',
      created_at: context.db.fn.now(),
      updated_at: context.db.fn.now()
    };

    if ('owner_client_id' in contractColumns) {
      contractData.owner_client_id = targetClientId;
    }

    await tenantTable(context, 'contracts')
      .insert(contractData)
      .onConflict(['tenant', 'contract_id'])
      .merge({
        contract_name: contractData.contract_name,
        contract_description: contractData.contract_description,
        billing_frequency: contractData.billing_frequency,
        is_active: contractHeaderIsActive,
        status: contractHeaderStatus,
        is_template: contractData.is_template,
        currency_code: contractData.currency_code,
        // From the inserted row: Citus refuses a function in DO UPDATE SET.
        updated_at: context.db.raw('excluded.updated_at'),
        ...(contractData.owner_client_id ? { owner_client_id: contractData.owner_client_id } : {})
      });
  }

  if (await context.db.schema.hasTable('client_contracts')) {
    await tenantTable(context, 'client_contracts')
      .insert({
        tenant: context.tenantId,
        client_contract_id: clientContractId,
        client_id: targetClientId,
        contract_id: contractId,
        start_date: options.startDate ?? '2025-02-01',
        end_date: options.endDate ?? null,
        is_active: assignmentIsActive,
        status: assignmentStatus,
        po_number: assignmentPoNumber,
        po_amount: assignmentPoAmount,
        po_required: assignmentPoRequired,
        template_contract_id: null,
        created_at: context.db.fn.now(),
        updated_at: context.db.fn.now()
      })
      .onConflict(['tenant', 'client_contract_id'])
      .merge({
        client_id: targetClientId,
        contract_id: contractId,
        start_date: options.startDate ?? '2025-02-01',
        end_date: options.endDate ?? null,
        is_active: assignmentIsActive,
        status: assignmentStatus,
        po_number: assignmentPoNumber,
        po_amount: assignmentPoAmount,
        po_required: assignmentPoRequired,
        template_contract_id: null,
        updated_at: context.db.raw('excluded.updated_at')
      });
  }

  const contractLineColumns = await context.db('contract_lines').columnInfo();
  const contractLineData: Record<string, unknown> = {
    contract_line_id: contractLineId,
    tenant: context.tenantId,
    contract_line_name: planName,
    billing_frequency: billingFrequency,
    is_custom: false,
    contract_line_type: 'Fixed',
    custom_rate: baseRateCents,
    enable_proration: enableProration,
    billing_cycle_alignment: billingCycleAlignment,
    billing_timing: billingTiming,
  };

  if ('contract_id' in contractLineColumns) {
    contractLineData.contract_id = contractId;
  }

  if ('cadence_owner' in contractLineColumns) {
    contractLineData.cadence_owner = cadenceOwner;
  }

  // Primary contract line tables
  await tenantTable(context, 'contract_lines')
    .insert(contractLineData)
    .onConflict(['tenant', 'contract_line_id'])
    .merge({
      contract_line_name: planName,
      billing_frequency: billingFrequency,
      contract_line_type: 'Fixed',
      custom_rate: baseRateCents,
      enable_proration: enableProration,
      billing_cycle_alignment: billingCycleAlignment,
      billing_timing: billingTiming,
      ...(contractLineData.contract_id ? { contract_id: contractId } : {}),
      ...(contractLineData.cadence_owner ? { cadence_owner: cadenceOwner } : {}),
    });

  await tenantTable(context, 'contract_line_service_configuration')
    .insert({
      config_id: configId,
      contract_line_id: contractLineId,
      service_id: serviceId,
      configuration_type: 'Fixed',
      custom_rate: null,
      quantity,
      tenant: context.tenantId
    })
    .onConflict(['tenant', 'config_id'])
    .merge({
      contract_line_id: contractLineId,
      service_id: serviceId,
      configuration_type: 'Fixed',
      custom_rate: null,
      quantity
    });

  await tenantTable(context, 'contract_line_service_fixed_config')
    .insert({
      config_id: configId,
      tenant: context.tenantId,
      base_rate: baseRateCents,
      base_rate_basis: baseRateCents == null ? null : 'share'
    })
    .onConflict(['tenant', 'config_id'])
    .merge({ base_rate: baseRateCents, base_rate_basis: baseRateCents == null ? null : 'share' });

  await tenantTable(context, 'contract_line_services')
    .insert({
      tenant: context.tenantId,
      contract_line_id: contractLineId,
      service_id: serviceId,
      quantity,
      custom_rate: null
    })
    .onConflict(['tenant', 'service_id', 'contract_line_id'])
    .merge({ quantity, custom_rate: null });

  if (await context.db.schema.hasTable('client_contract_lines')) {
    await tenantTable(context, 'client_contract_lines')
      .insert({
        tenant: context.tenantId,
        client_contract_line_id: clientContractLineId,
        client_id: targetClientId,
        contract_line_id: contractLineId,
        start_date: options.startDate ?? '2025-02-01',
        end_date: options.endDate ?? null,
        is_active: clientContractLineIsActive
      })
      .onConflict(['tenant', 'client_contract_line_id'])
      .merge({
        client_id: targetClientId,
        contract_line_id: contractLineId,
        start_date: options.startDate ?? '2025-02-01',
        end_date: options.endDate ?? null,
        is_active: clientContractLineIsActive
      });
  }

  const legacyPlanTablesExist = await context.db.schema.hasTable('billing_plans');

  if (legacyPlanTablesExist) {
    await context.db('billing_plans')
      .insert({
        plan_id: legacyPlanId,
        tenant: context.tenantId,
        plan_name: planName,
        billing_frequency: billingFrequency,
        is_custom: false,
        plan_type: 'Fixed'
      })
      .onConflict(['tenant', 'plan_id'])
      .merge({
        plan_name: planName,
        billing_frequency: billingFrequency,
        plan_type: 'Fixed'
      });

    await context.db('billing_plan_fixed_config')
      .insert({
        plan_id: legacyPlanId,
        tenant: context.tenantId,
        base_rate: baseRateCents,
        enable_proration: enableProration,
        billing_cycle_alignment: billingCycleAlignment
      })
      .onConflict(['tenant', 'plan_id'])
      .merge({
        base_rate: baseRateCents,
        enable_proration: enableProration,
        billing_cycle_alignment: billingCycleAlignment
      });

    await context.db('plan_service_configuration')
      .insert({
        config_id: configId,
        plan_id: legacyPlanId,
        service_id: serviceId,
        configuration_type: 'Fixed',
        custom_rate: null,
        quantity,
        tenant: context.tenantId
      })
      .onConflict(['tenant', 'config_id'])
      .merge({
        plan_id: legacyPlanId,
        service_id: serviceId,
        configuration_type: 'Fixed',
        custom_rate: null,
        quantity
      });

    await context.db('plan_service_fixed_config')
      .insert({
        config_id: configId,
        tenant: context.tenantId,
        base_rate: detailBaseRateCents
      })
      .onConflict(['tenant', 'config_id'])
      .merge({ base_rate: detailBaseRateCents });

    await context.db('plan_services')
      .insert({
        tenant: context.tenantId,
        plan_id: legacyPlanId,
        service_id: serviceId,
        quantity,
        custom_rate: null
      })
      .onConflict(['tenant', 'service_id', 'plan_id'])
      .merge({ quantity, custom_rate: null });

    await context.db('client_billing_plans')
      .insert({
        tenant: context.tenantId,
        client_billing_plan_id: legacyClientPlanId,
        client_id: targetClientId,
        plan_id: legacyPlanId,
        service_category: null,
        is_active: assignmentIsActive,
        start_date: options.startDate ?? '2025-02-01',
        end_date: options.endDate ?? null,
        client_bundle_id: null
      })
      .onConflict(['tenant', 'client_billing_plan_id'])
      .merge({
        client_id: targetClientId,
        plan_id: legacyPlanId,
        is_active: assignmentIsActive,
        start_date: options.startDate ?? '2025-02-01',
        end_date: options.endDate ?? null
      });
  }

  const now = context.db.fn.now();
  const effectiveDate = `${options.startDate ?? '2025-02-01'}T00:00:00Z`;
  const customRateCentsValue = options.customRateCents ?? null;

  const hasLegacyClientServiceTables =
    (await context.db.schema.hasTable('client_contract_services')) &&
    (await context.db.schema.hasTable('client_contract_service_configuration')) &&
    (await context.db.schema.hasTable('client_contract_service_fixed_config'));

  if (hasLegacyClientServiceTables) {
    const legacyClientContractServices = () => dynamicTenantTable(
      context,
      'client_contract_services',
      'tenant',
      'billing test helper writes legacy client_contract_services before facade metadata exists'
    );
    const legacyClientContractServiceConfiguration = () => dynamicTenantTable(
      context,
      'client_contract_service_configuration',
      'tenant',
      'billing test helper writes legacy client_contract_service_configuration before facade metadata exists'
    );
    const legacyClientContractServiceFixedConfig = () => dynamicTenantTable(
      context,
      'client_contract_service_fixed_config',
      'tenant',
      'billing test helper writes legacy client_contract_service_fixed_config before facade metadata exists'
    );

    let existingClientService = await legacyClientContractServices()
      .where({
        client_contract_line_id: clientContractLineId,
        service_id: serviceId
      })
      .first<{ client_contract_service_id: string }>('client_contract_service_id');

    const clientContractServiceId = existingClientService?.client_contract_service_id ?? uuidv4();

    if (existingClientService) {
      await legacyClientContractServices()
        .where({
          client_contract_service_id: clientContractServiceId
        })
        .update({
          quantity,
          custom_rate: customRateCentsValue,
          updated_at: now
        });
    } else {
      await legacyClientContractServices().insert({
        tenant: context.tenantId,
        client_contract_service_id: clientContractServiceId,
        client_contract_line_id: clientContractLineId,
        service_id: serviceId,
        quantity,
        custom_rate: customRateCentsValue,
        effective_date: effectiveDate,
        created_at: now,
        updated_at: now
      });
    }

    let existingClientConfig = await legacyClientContractServiceConfiguration()
      .where({
        client_contract_service_id: clientContractServiceId
      })
      .first<{ config_id: string }>('config_id');

    const clientConfigId = existingClientConfig?.config_id ?? uuidv4();

    if (existingClientConfig) {
      await legacyClientContractServiceConfiguration()
        .where({
          config_id: clientConfigId
        })
        .update({
          configuration_type: 'Fixed',
          custom_rate: customRateCentsValue,
          quantity,
          updated_at: now
        });
    } else {
      await legacyClientContractServiceConfiguration().insert({
        tenant: context.tenantId,
        config_id: clientConfigId,
        client_contract_service_id: clientContractServiceId,
        configuration_type: 'Fixed',
        custom_rate: customRateCentsValue,
        quantity,
        created_at: now,
        updated_at: now
      });
    }

    await legacyClientContractServiceFixedConfig()
      .insert({
        tenant: context.tenantId,
        config_id: clientConfigId,
        base_rate: baseRateCents,
        enable_proration: enableProration,
        billing_cycle_alignment: billingCycleAlignment,
        created_at: now,
        updated_at: now
      })
      .onConflict(['tenant', 'config_id'])
      .merge({
        base_rate: baseRateCents,
        enable_proration: enableProration,
        billing_cycle_alignment: billingCycleAlignment,
        updated_at: now
      });
  }

  // Both are opt-in: this fixture is used by tier-1 suites that already
  // materialize their own periods, and a second sync for the same
  // schedule/period/revision violates
  // recurring_service_periods_tenant_schedule_period_revision_uidx.
  if (options.ensureBillingEmail) {
    await ensureClientBillingEmail(context, targetClientId);
  }
  if (options.materializeServicePeriods) {
    await materializeRecurringServicePeriods(context, contractLineId);
  }

  return {
    planId: legacyPlanId,
    clientBillingPlanId: legacyClientPlanId,
    contractLineId,
    clientContractLineId,
    contractId,
    clientContractId
  };
}

// Invoice generation refuses clients that resolve to no billing recipient
// (validateClientBillingEmail: billing contact, then clients.billing_email, then a
// billing-or-default client_locations email). Clients created straight through
// createEntity satisfy none of those, so this seeds the location email.
export async function ensureClientBillingEmail(
  context: BillingFixtureContext,
  clientId?: string
): Promise<void> {
  const targetClientId = clientId ?? context.clientId;

  const existing = await tenantTable(context, 'client_locations')
    .where({ client_id: targetClientId })
    .andWhere(function scopeToBillable(this: Knex.QueryBuilder) {
      this.where('is_billing_address', true).orWhere('is_default', true);
    })
    .whereNotNull('email')
    .first();

  if (existing) {
    return;
  }

  await tenantTable(context, 'client_locations').insert({
    tenant: context.tenantId,
    location_id: uuidv4(),
    client_id: targetClientId,
    location_name: 'Billing',
    address_line1: '123 Test St',
    city: 'Test City',
    country_code: 'US',
    country_name: 'United States',
    region_code: 'US-NY',
    is_billing_address: true,
    is_default: false,
    email: `billing-${targetClientId}@example.com`,
    is_active: true,
    created_at: context.db.fn.now(),
    updated_at: context.db.fn.now()
  });
}

// Recurring generation (and generateInvoiceForCycle) select their members from
// recurring_service_periods. Fixtures that only write contracts/contract_lines
// leave that table empty, and the action then returns "Recurring service periods were not materialized...".
export async function materializeRecurringServicePeriods(
  context: BillingFixtureContext,
  contractLineId: string
): Promise<void> {
  const { syncRecurringServicePeriodsForContractLine } = await import(
    '@alga-psa/billing/actions/recurringServicePeriodSync'
  );

  await context.db.transaction(async (trx) => {
    await syncRecurringServicePeriodsForContractLine(trx, {
      tenant: context.tenantId,
      contractLineId,
      sourceRunPrefix: 'test-fixture'
    });
  });
}

// Invoice generation resolves to {actionError}/{permissionError} for expected
// failures. Those objects are truthy, so `if (!invoice) throw` waves them
// through and the real cause only shows up as `expected undefined to be ...`.
export function unwrapInvoiceResult<T = any>(result: unknown): T {
  const value = result as { actionError?: string; permissionError?: string } | null;
  if (value && (value.actionError || value.permissionError)) {
    throw new Error(value.permissionError ?? value.actionError);
  }
  if (!result) {
    throw new Error('invoice generation returned no invoice');
  }
  return result as T;
}

const NO_DUE_WORK_PAGE_SIZE = 500;

function toDateOnly(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

/**
 * Test-only replacement for the retired cycle-id invoice-generation
 * action. Picks invoice members exactly the way Automatic Invoices does: the
 * real due-work reader (unbilled obligations only), narrowed to the cycle's
 * client + invoice window, then one `generateInvoiceForSelectionInputs` call
 * stamped with the cycle as bridge metadata.
 *
 * Returns a `NO_DUE_RECURRING_WORK` actionError when nothing is due. It never
 * falls back to already-billed members; fix the fixture instead.
 */
// LEVERAGE: friction due-work-client-window-filter — getAvailableRecurringDueWork has no client/invoice-window filter, so "due work for this client window" is done by paging and filtering. If a second caller appears (a REST "generate for cycle" or the preview follow-up), the reader should accept { clientId, invoiceWindow } directly.
export async function generateInvoiceForCycle(
  billingCycleId: string,
  options: IInvoiceGenerationRequestOptions = {},
): Promise<InvoiceViewModel | null | InvoiceGenerationActionError | { actionError: string; code: string }> {
  const { createTenantKnex } = await import('@alga-psa/db');
  const { toPlainDate, toISODate } = await import('@alga-psa/core');
  const { getAvailableRecurringDueWork, getNextBillingDate } = await import(
    '@alga-psa/billing/actions/billingAndTax'
  );
  const { generateInvoiceForSelectionInputs } = await import(
    '@alga-psa/billing/actions/invoiceGeneration'
  );

  const { knex, tenant } = await createTenantKnex();
  // Some suites resolve the tenant only through a mocked current user, so
  // createTenantKnex() can return a null tenant; billing_cycle_id is globally
  // unique, so look the cycle up directly in that case.
  const cycleQuery = tenant
    ? tenantDb(knex, tenant).table('client_billing_cycles')
    : knex('client_billing_cycles');
  const cycle = await cycleQuery.where({ billing_cycle_id: billingCycleId }).first();
  if (!cycle) {
    return { actionError: 'Billing cycle not found' };
  }

  let windowStart: string;
  let windowEnd: string;
  if (cycle.period_start_date && cycle.period_end_date) {
    windowStart = toISODate(toPlainDate(cycle.period_start_date));
    windowEnd = toISODate(toPlainDate(cycle.period_end_date));
  } else if (cycle.effective_date) {
    windowStart = toISODate(toPlainDate(cycle.effective_date));
    const next: any = await getNextBillingDate(cycle.client_id, windowStart);
    if (next && typeof next === 'object' && ('actionError' in next || 'permissionError' in next)) {
      return next;
    }
    windowEnd = toISODate(toPlainDate(next));
  } else {
    return { actionError: 'Invalid billing cycle dates' };
  }

  const selectorInputs: any[] = [];
  const seenIdentityKeys = new Set<string>();
  let page = 1;
  let totalPages = 1;
  while (page <= totalPages) {
    const result: any = await getAvailableRecurringDueWork({ page, pageSize: NO_DUE_WORK_PAGE_SIZE });
    if (result && 'permissionError' in result) {
      return result;
    }
    totalPages = result.totalPages;
    for (const candidate of result.invoiceCandidates) {
      if (
        candidate.clientId !== cycle.client_id ||
        toDateOnly(candidate.windowStart) !== windowStart ||
        toDateOnly(candidate.windowEnd) !== windowEnd
      ) {
        continue;
      }
      for (const member of candidate.members) {
        if (seenIdentityKeys.has(member.executionIdentityKey)) {
          continue;
        }
        seenIdentityKeys.add(member.executionIdentityKey);
        selectorInputs.push(member.selectorInput);
      }
    }
    page += 1;
  }

  if (selectorInputs.length === 0) {
    return {
      actionError: `No unbilled recurring work is due for billing cycle ${billingCycleId} (${cycle.client_id}, ${windowStart}→${windowEnd}).`,
      code: 'NO_DUE_RECURRING_WORK',
    };
  }

  // Contract-cadence windows do not bridge to the client calendar, so naming a
  // cycle for them would be rejected as a mismatch.
  const bridgesClientCalendar = selectorInputs.some(
    (selector) => selector.executionWindow?.kind === 'client_cadence_window',
  );

  // This helper explicitly requests a cycle's invoice, including after a client
  // merge. Calendar bridge metadata alone must not select the invoice profile.
  return generateInvoiceForSelectionInputs(selectorInputs, {
    ...options,
    billingProfileId: options.billingProfileId ?? cycle.billing_profile_id ?? undefined,
  }, bridgesClientCalendar ? { billingCycleId } : undefined);
}

// generateManualInvoice returns a {success, invoice} | {success:false, error}
// union rather than the invoice itself; reading .invoice_id off the wrapper
// silently yields undefined and surfaces later as an undefined-binding error.
export function unwrapManualInvoice<T = any>(result: unknown): T {
  const value = result as { success?: boolean; invoice?: T; error?: string } | null;
  if (!value || value.success !== true || !value.invoice) {
    throw new Error(value?.error ?? 'generateManualInvoice failed');
  }
  return value.invoice;
}

// persistInvoiceCharges marks each usage charge's source usage_tracking row
// invoiced and throws when it can't, so every fabricated usageId needs a real
// row behind it. Recurring charges carrying service-period fields also need a
// config_id for the invoice_charge_details linkage.
export async function seedBillingChargeSources(
  context: BillingFixtureContext,
  charges: Array<Record<string, unknown>>,
  options: { clientId?: string; usageDate?: string } = {}
): Promise<void> {
  const targetClientId = options.clientId ?? context.clientId;

  for (const charge of charges) {
    if (!charge.config_id) {
      charge.config_id = uuidv4();
    }

    if (charge.type !== 'usage' || !charge.usageId) {
      continue;
    }

    await tenantTable(context, 'usage_tracking')
      .insert({
        tenant: context.tenantId,
        usage_id: charge.usageId as string,
        service_id: charge.serviceId as string,
        client_id: targetClientId,
        usage_date: (charge.servicePeriodStart as string) ?? options.usageDate ?? '2023-01-01',
        quantity: (charge.quantity as number) ?? 1,
        invoiced: false
      })
      .onConflict(['tenant', 'usage_id'])
      .ignore();
  }
}

// Attaches an already-created contract_lines row to a client. Replaces the
// direct client_contract_lines inserts tests used before that table was dropped
// (20251207140000); the live chain is contracts -> client_contracts, with
// contract_lines.contract_id pointing at the header.
export async function assignContractLineToClient(
  context: BillingFixtureContext,
  contractLineId: string,
  options: AssignContractLineOptions = {}
): Promise<{ contractId: string; clientContractId: string; clientContractLineId: string }> {
  const contractId = options.contractId ?? uuidv4();
  const clientContractId = options.clientContractId ?? uuidv4();
  const clientContractLineId = options.clientContractLineId ?? uuidv4();
  const targetClientId = options.clientId ?? context.clientId;
  const startDate = options.startDate ?? '2025-02-01';
  const endDate = options.endDate ?? null;
  const isActive = options.isActive ?? true;
  const contractName = options.contractName ?? 'Test Contract';
  const billingFrequency = options.billingFrequency ?? 'monthly';

  if (await context.db.schema.hasTable('contracts')) {
    const contractColumns = await context.db('contracts').columnInfo();
    const contractData: Record<string, unknown> = {
      tenant: context.tenantId,
      contract_id: contractId,
      contract_name: contractName,
      contract_description: `${contractName} fixture`,
      billing_frequency: billingFrequency,
      is_active: options.contractHeaderIsActive ?? true,
      status: options.contractHeaderStatus ?? 'Active',
      is_template: false,
      currency_code: 'USD',
      created_at: context.db.fn.now(),
      updated_at: context.db.fn.now()
    };

    if ('owner_client_id' in contractColumns) {
      contractData.owner_client_id = targetClientId;
    }

    await tenantTable(context, 'contracts')
      .insert(contractData)
      .onConflict(['tenant', 'contract_id'])
      .merge({ contract_name: contractName, updated_at: context.db.raw('excluded.updated_at') });
  }

  if (await context.db.schema.hasTable('client_contracts')) {
    await tenantTable(context, 'client_contracts')
      .insert({
        tenant: context.tenantId,
        client_contract_id: clientContractId,
        client_id: targetClientId,
        contract_id: contractId,
        start_date: startDate,
        end_date: endDate,
        // client_contracts.status is the renewal status
        // (client_contracts_renewal_status_check), not an assignment state.
        is_active: isActive,
        status: options.assignmentStatus ?? 'pending',
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
        created_at: context.db.fn.now(),
        updated_at: context.db.fn.now()
      })
      .onConflict(['tenant', 'client_contract_id'])
      .merge({ is_active: isActive, start_date: startDate, end_date: endDate, updated_at: context.db.raw('excluded.updated_at') });
  }

  const contractLineColumns = await context.db('contract_lines').columnInfo();
  if ('contract_id' in contractLineColumns) {
    await tenantTable(context, 'contract_lines')
      .where({ contract_line_id: contractLineId })
      .update({ contract_id: contractId });
  }

  if (await context.db.schema.hasTable('client_contract_lines')) {
    await tenantTable(context, 'client_contract_lines')
      .insert({
        tenant: context.tenantId,
        client_contract_line_id: clientContractLineId,
        client_id: targetClientId,
        contract_line_id: contractLineId,
        start_date: startDate,
        end_date: endDate,
        is_active: isActive
      })
      .onConflict(['tenant', 'client_contract_line_id'])
      .merge({ contract_line_id: contractLineId, is_active: isActive });
  }

  await ensureClientBillingEmail(context, targetClientId);

  if (options.materializeServicePeriods ?? true) {
    await materializeRecurringServicePeriods(context, contractLineId);
  }

  return { contractId, clientContractId, clientContractLineId };
}

export async function createConcurrentFixedPlanAssignments(
  context: BillingFixtureContext,
  serviceId: string,
  assignments: CreateFixedPlanOptions[]
): Promise<Array<{
  planId: string;
  clientBillingPlanId: string;
  contractLineId: string;
  clientContractLineId: string;
  contractId: string;
  clientContractId: string;
}>> {
  if (assignments.length < 2) {
    throw new Error('createConcurrentFixedPlanAssignments requires at least two assignments');
  }

  const seededAssignments: Array<{
    planId: string;
    clientBillingPlanId: string;
    contractLineId: string;
    clientContractLineId: string;
    contractId: string;
    clientContractId: string;
  }> = [];

  for (const assignmentOptions of assignments) {
    seededAssignments.push(await createFixedPlanAssignment(context, serviceId, {
      startDate: '2025-02-01',
      endDate: null,
      assignmentIsActive: true,
      ...assignmentOptions,
    }));
  }

  return seededAssignments;
}

export async function seedConcurrentClientContractAssignmentsDirect(
  context: BillingFixtureContext,
  assignments: DirectConcurrentAssignmentSeedOptions[]
): Promise<Array<{ contractId: string; clientContractId: string }>> {
  if (assignments.length < 2) {
    throw new Error('seedConcurrentClientContractAssignmentsDirect requires at least two assignments');
  }

  const hasContractsTable = await context.db.schema.hasTable('contracts');
  const hasClientContractsTable = await context.db.schema.hasTable('client_contracts');
  if (!hasContractsTable || !hasClientContractsTable) {
    throw new Error('contracts and client_contracts tables are required for direct concurrent assignment seeding');
  }

  const seeded: Array<{ contractId: string; clientContractId: string }> = [];

  for (const assignment of assignments) {
    const contractId = assignment.contractId ?? uuidv4();
    const clientContractId = assignment.clientContractId ?? uuidv4();
    const targetClientId = assignment.clientId ?? context.clientId;
    const contractName = assignment.contractName ?? `Direct Assignment ${seeded.length + 1}`;
    const contractHeaderIsActive = assignment.contractHeaderIsActive ?? true;
    const contractHeaderStatus = assignment.contractHeaderStatus ?? 'Active';
    const assignmentIsActive = assignment.assignmentIsActive ?? true;
    const assignmentStatus = assignment.assignmentStatus ?? 'active';
    const startDate = assignment.startDate ?? '2025-02-01';
    const endDate = assignment.endDate ?? null;

    await context.createEntity('contracts', {
      contract_id: contractId,
      contract_name: contractName,
      contract_description: `${contractName} direct-seeded fixture`,
      billing_frequency: 'monthly',
      is_active: contractHeaderIsActive,
      status: contractHeaderStatus,
      is_template: false,
      currency_code: 'USD',
      owner_client_id: targetClientId,
      created_at: context.db.fn.now(),
      updated_at: context.db.fn.now(),
    }, 'contract_id');

    await context.createEntity('client_contracts', {
      client_contract_id: clientContractId,
      client_id: targetClientId,
      contract_id: contractId,
      start_date: startDate,
      end_date: endDate,
      is_active: assignmentIsActive,
      status: assignmentStatus,
      po_required: false,
      po_number: null,
      po_amount: null,
      template_contract_id: null,
      created_at: context.db.fn.now(),
      updated_at: context.db.fn.now(),
    }, 'client_contract_id');

    seeded.push({ contractId, clientContractId });
  }

  return seeded;
}

export async function ensureClientPlanBundlesTable(context: BillingFixtureContext): Promise<void> {
  await context.db.raw(`
    CREATE TABLE IF NOT EXISTS client_plan_bundles (
      bundle_id UUID PRIMARY KEY,
      client_id UUID NOT NULL,
      tenant UUID NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      start_date TIMESTAMPTZ NOT NULL,
      end_date TIMESTAMPTZ,
      po_required BOOLEAN NOT NULL DEFAULT FALSE,
      po_number TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

export async function ensureDefaultBillingSettings(
  context: BillingFixtureContext,
  options: BillingSettingsOptions = {}
): Promise<void> {
  const {
    zeroDollarInvoiceHandling = 'normal',
    suppressZeroDollarInvoices = false,
    enableCreditExpiration = false,
    creditExpirationDays = 365,
    creditExpirationNotificationDays = [30, 7, 1]
  } = options;

  const notificationArraySql = `ARRAY[${creditExpirationNotificationDays.map(() => '?').join(',')}]::INTEGER[]`;

  const hasDefaultSettingsTable = await context.db.schema.hasTable('default_billing_settings');
  if (hasDefaultSettingsTable) {
    await tenantTable(context, 'default_billing_settings')
      .insert({
        tenant: context.tenantId,
        zero_dollar_invoice_handling: zeroDollarInvoiceHandling,
        suppress_zero_dollar_invoices: suppressZeroDollarInvoices,
        enable_credit_expiration: enableCreditExpiration,
        credit_expiration_days: creditExpirationDays,
        credit_expiration_notification_days: context.db.raw(notificationArraySql, creditExpirationNotificationDays),
        created_at: context.db.fn.now(),
        updated_at: context.db.fn.now()
      })
      .onConflict('tenant')
      .merge({
        zero_dollar_invoice_handling: zeroDollarInvoiceHandling,
        suppress_zero_dollar_invoices: suppressZeroDollarInvoices,
        enable_credit_expiration: enableCreditExpiration,
        credit_expiration_days: creditExpirationDays,
        credit_expiration_notification_days: context.db.raw('excluded.credit_expiration_notification_days'),
        updated_at: context.db.raw('excluded.updated_at')
      });
  }

  const hasCompanySettingsTable = await context.db.schema.hasTable('company_billing_settings');
  if (hasCompanySettingsTable) {
    await context.db('company_billing_settings')
      .insert({
        tenant: context.tenantId,
        company_id: context.clientId,
        zero_dollar_invoice_handling: zeroDollarInvoiceHandling,
        suppress_zero_dollar_invoices: suppressZeroDollarInvoices,
        enable_credit_expiration: enableCreditExpiration,
        credit_expiration_days: creditExpirationDays,
        credit_expiration_notification_days: context.db.raw(notificationArraySql, creditExpirationNotificationDays),
        created_at: context.db.fn.now(),
        updated_at: context.db.fn.now()
      })
      .onConflict(['tenant', 'company_id'])
      .merge({
        zero_dollar_invoice_handling: zeroDollarInvoiceHandling,
        suppress_zero_dollar_invoices: suppressZeroDollarInvoices,
        enable_credit_expiration: enableCreditExpiration,
        credit_expiration_days: creditExpirationDays,
        credit_expiration_notification_days: context.db.raw('excluded.credit_expiration_notification_days'),
        updated_at: context.db.raw('excluded.updated_at')
      });
  }
}

export async function addServiceToFixedPlan(
  context: BillingFixtureContext,
  planId: string,
  serviceId: string,
  options: AddServiceToPlanOptions = {}
): Promise<string> {
  const configId = uuidv4();
  const quantity = options.quantity ?? 1;
  const detailBaseRateCents = options.detailBaseRateCents ?? 0;

  // Insert into new contract line tables
  await tenantTable(context, 'contract_line_service_configuration')
    .insert({
      config_id: configId,
      contract_line_id: planId,
      service_id: serviceId,
      configuration_type: 'Fixed',
      custom_rate: null,
      quantity,
      tenant: context.tenantId
    });

  await tenantTable(context, 'contract_line_service_fixed_config')
    .insert({
      config_id: configId,
      tenant: context.tenantId,
      base_rate: detailBaseRateCents,
      base_rate_basis: 'share'
    });

  await tenantTable(context, 'contract_line_services')
    .insert({
      tenant: context.tenantId,
      contract_line_id: planId,
      service_id: serviceId,
      quantity,
      custom_rate: null
    })
    .onConflict(['tenant', 'service_id', 'contract_line_id'])
    .merge({ quantity, custom_rate: null });

  const planServiceConfigExists = await context.db.schema.hasTable('plan_service_configuration');
  const planServiceFixedExists = await context.db.schema.hasTable('plan_service_fixed_config');
  const planServicesExists = await context.db.schema.hasTable('plan_services');

  if (planServiceConfigExists && planServiceFixedExists && planServicesExists) {
    // Insert into legacy plan tables for compatibility
    await context.db('plan_service_configuration')
      .insert({
        config_id: configId,
        plan_id: planId,
        service_id: serviceId,
        configuration_type: 'Fixed',
        custom_rate: null,
        quantity,
        tenant: context.tenantId
      });

    await context.db('plan_service_fixed_config')
      .insert({
        config_id: configId,
        tenant: context.tenantId,
        base_rate: detailBaseRateCents
      });

    await context.db('plan_services')
      .insert({
        tenant: context.tenantId,
        plan_id: planId,
        service_id: serviceId,
        quantity,
        custom_rate: null
      })
      .onConflict(['tenant', 'service_id', 'plan_id'])
      .merge({ quantity, custom_rate: null });
  }

  return configId;
}

let planBucketConfigColumnsCache: Record<string, unknown> | null | undefined;
let contractLineBucketConfigColumnsCache: Record<string, unknown> | null | undefined;
let bucketUsageColumnsCache: Record<string, unknown> | null | undefined;
let clientContractBucketConfigColumnsCache: Record<string, unknown> | null | undefined;

async function ensurePlanBucketConfigColumns(context: BillingFixtureContext): Promise<Record<string, unknown> | null> {
  if (planBucketConfigColumnsCache === undefined) {
    const tableExists = await context.db.schema.hasTable('plan_service_bucket_config');

    if (!tableExists) {
      planBucketConfigColumnsCache = null;
    } else {
      try {
        planBucketConfigColumnsCache = await context.db('plan_service_bucket_config').columnInfo();
      } catch (error) {
        planBucketConfigColumnsCache = null;
      }
    }
  }

  return planBucketConfigColumnsCache ?? null;
}

async function ensureContractLineBucketConfigColumns(context: BillingFixtureContext): Promise<Record<string, unknown> | null> {
  if (contractLineBucketConfigColumnsCache === undefined) {
    try {
      contractLineBucketConfigColumnsCache = await context.db('contract_line_service_bucket_config').columnInfo();
    } catch (error) {
      contractLineBucketConfigColumnsCache = null;
    }
  }

  return contractLineBucketConfigColumnsCache ?? null;
}

async function ensureBucketUsageColumns(context: BillingFixtureContext): Promise<Record<string, unknown> | null> {
  if (bucketUsageColumnsCache === undefined) {
    try {
      bucketUsageColumnsCache = await context.db('bucket_usage').columnInfo();
    } catch (error) {
      bucketUsageColumnsCache = null;
    }
  }

  return bucketUsageColumnsCache ?? null;
}

async function ensureClientContractBucketConfigColumns(context: BillingFixtureContext): Promise<Record<string, unknown> | null> {
  if (clientContractBucketConfigColumnsCache === undefined) {
    try {
      clientContractBucketConfigColumnsCache = await context.db('client_contract_service_bucket_config').columnInfo();
    } catch (error) {
      clientContractBucketConfigColumnsCache = null;
    }
  }

  return clientContractBucketConfigColumnsCache ?? null;
}

export async function createBucketOverlayForPlan(
  context: BillingFixtureContext,
  planId: string,
  options: CreateBucketOverlayOptions = {}
): Promise<{ configId: string; serviceId: string }> {
  const totalMinutes = options.totalMinutes ?? Math.round((options.totalHours ?? 40) * 60);
  const overageRateCents = options.overageRateCents ?? 0;
  const allowRollover = options.allowRollover ?? false;
  const billingPeriod = options.billingPeriod ?? 'monthly';

  // Identify the service this overlay should attach to, defaulting to the fixed configuration for the plan.
  let serviceId = options.serviceId;
  let quantity: number | null = null;
  let customRate: number | null = null;

  let contractBaseConfig;

  if (serviceId) {
    contractBaseConfig = await tenantTable(context, 'contract_line_service_configuration')
      .where({
        contract_line_id: planId,
        service_id: serviceId
      })
      .whereNot('configuration_type', 'Bucket')
      .first<{ service_id: string; quantity?: number | null; custom_rate?: number | null }>();
  } else {
    contractBaseConfig = await tenantTable(context, 'contract_line_service_configuration')
      .where({
        contract_line_id: planId
      })
      .whereNot('configuration_type', 'Bucket')
      .orderBy('created_at', 'asc')
      .first<{ service_id: string; quantity?: number | null; custom_rate?: number | null }>();

    if (contractBaseConfig) {
      serviceId = contractBaseConfig.service_id;
    }
  }

  if (contractBaseConfig) {
    quantity = contractBaseConfig.quantity ?? null;
    customRate = contractBaseConfig.custom_rate ?? null;
  }

  let planBaseConfig;
  const legacyPlanServiceConfiguration = () => dynamicTenantTable(
    context,
    'plan_service_configuration',
    'tenant',
    'billing test helper reads legacy plan_service_configuration before facade metadata exists'
  );
  if (!serviceId) {
    planBaseConfig = await legacyPlanServiceConfiguration()
      .where({
        plan_id: planId
      })
      .whereNot('configuration_type', 'Bucket')
      .orderBy('created_at', 'asc')
      .first<{ service_id: string; quantity?: number | null; custom_rate?: number | null }>();

    if (planBaseConfig) {
      serviceId = planBaseConfig.service_id;
      quantity = planBaseConfig.quantity ?? quantity;
      customRate = planBaseConfig.custom_rate ?? customRate;
    }
  } else if (!contractBaseConfig) {
    planBaseConfig = await legacyPlanServiceConfiguration()
      .where({
        plan_id: planId,
        service_id: serviceId
      })
      .whereNot('configuration_type', 'Bucket')
      .first<{ service_id: string; quantity?: number | null; custom_rate?: number | null }>();

    if (planBaseConfig) {
      quantity = planBaseConfig.quantity ?? quantity;
      customRate = planBaseConfig.custom_rate ?? customRate;
    }
  }

  if (!serviceId) {
    throw new Error(`Unable to determine service for bucket overlay on plan ${planId}`);
  }

  // Reuse existing overlay config if one exists so tests can update settings idempotently.
  const existingOverlayConfig = await tenantTable(context, 'contract_line_service_configuration')
    .where({
      contract_line_id: planId,
      service_id: serviceId,
      configuration_type: 'Bucket'
    })
    .first<{ config_id: string }>();

  const configId = options.configId ?? existingOverlayConfig?.config_id ?? uuidv4();

  await tenantTable(context, 'contract_line_services')
    .insert({
      tenant: context.tenantId,
      contract_line_id: planId,
      service_id: serviceId,
      quantity,
      custom_rate: customRate
    })
    .onConflict(['tenant', 'service_id', 'contract_line_id'])
    .merge({ quantity, custom_rate: customRate });

  await tenantTable(context, 'contract_line_service_configuration')
    .insert({
      config_id: configId,
      contract_line_id: planId,
      service_id: serviceId,
      configuration_type: 'Bucket',
      custom_rate: null,
      quantity: null,
      tenant: context.tenantId
    })
    .onConflict(['tenant', 'config_id'])
    .merge({
      contract_line_id: planId,
      service_id: serviceId,
      configuration_type: 'Bucket'
    });

  const contractBucketColumns = await ensureContractLineBucketConfigColumns(context);
  if (!contractBucketColumns) {
    throw new Error('contract_line_service_bucket_config table is unavailable');
  }

  const contractTotalMinutesColumn = contractBucketColumns.total_minutes
    ? 'total_minutes'
    : contractBucketColumns.total_hours
      ? 'total_hours'
      : null;

  if (!contractTotalMinutesColumn) {
    throw new Error('Unable to determine total minutes column for contract bucket config');
  }

  const contractBucketData: Record<string, unknown> = {
    config_id: configId,
    tenant: context.tenantId,
    billing_period: billingPeriod,
    overage_rate: overageRateCents,
    allow_rollover: allowRollover
  };

  if (contractTotalMinutesColumn === 'total_minutes') {
    contractBucketData.total_minutes = totalMinutes;
  } else {
    contractBucketData.total_hours = Math.round(totalMinutes / 60);
  }

  const contractBucketUpdate: Record<string, unknown> = {
    billing_period: contractBucketData.billing_period,
    overage_rate: contractBucketData.overage_rate,
    allow_rollover: contractBucketData.allow_rollover,
  };

  if (contractTotalMinutesColumn === 'total_minutes') {
    contractBucketUpdate.total_minutes = contractBucketData.total_minutes;
  } else {
    contractBucketUpdate.total_hours = contractBucketData.total_hours;
  }

  await tenantTable(context, 'contract_line_service_bucket_config')
    .insert(contractBucketData)
    .onConflict(['tenant', 'config_id'])
    .merge(contractBucketUpdate);

  const planServicesTableExists = await context.db.schema.hasTable('plan_services');

  if (planServicesTableExists) {
    const planServiceConfigExists = await context.db.schema.hasTable('plan_service_configuration');
    const planServiceBucketExists = await context.db.schema.hasTable('plan_service_bucket_config');

    if (planServiceConfigExists && planServiceBucketExists) {
      await context.db('plan_services')
        .insert({
          tenant: context.tenantId,
          plan_id: planId,
          service_id: serviceId,
          quantity,
          custom_rate: customRate
        })
        .onConflict(['tenant', 'service_id', 'plan_id'])
        .merge({ quantity, custom_rate: customRate });

      // Maintain legacy plan_service_* tables so tests remain compatible during the transition.
      await context.db('plan_service_configuration')
        .insert({
          config_id: configId,
          plan_id: planId,
          service_id: serviceId,
          configuration_type: 'Bucket',
          custom_rate: null,
          quantity: null,
          tenant: context.tenantId
        })
        .onConflict(['tenant', 'config_id'])
        .merge({
          plan_id: planId,
          service_id: serviceId,
          configuration_type: 'Bucket'
        });

      const planBucketColumns = await ensurePlanBucketConfigColumns(context);

      if (planBucketColumns) {
        const planTotalMinutesColumn = planBucketColumns.total_minutes
          ? 'total_minutes'
          : planBucketColumns.total_hours
            ? 'total_hours'
            : null;

        if (planTotalMinutesColumn) {
          const planBucketData: Record<string, unknown> = {
            config_id: configId,
            tenant: context.tenantId,
            billing_period: billingPeriod,
            overage_rate: overageRateCents,
            allow_rollover: allowRollover
          };

          if (planTotalMinutesColumn === 'total_minutes') {
            planBucketData.total_minutes = totalMinutes;
          } else {
            planBucketData.total_hours = Math.round(totalMinutes / 60);
          }

          const planBucketUpdate: Record<string, unknown> = {
            billing_period: planBucketData.billing_period,
            overage_rate: planBucketData.overage_rate,
            allow_rollover: planBucketData.allow_rollover,
          };

          if (planTotalMinutesColumn === 'total_minutes') {
            planBucketUpdate.total_minutes = planBucketData.total_minutes;
          } else {
            planBucketUpdate.total_hours = planBucketData.total_hours;
          }

          await context.db('plan_service_bucket_config')
            .insert(planBucketData)
            .onConflict(['tenant', 'config_id'])
            .merge(planBucketUpdate);
        }
      }
    }
  }

  // The legacy client_contract_services* chain was dropped from the live
  // schema; only mirror the overlay into it on schema iterations that still
  // carry those tables.
  if (!(await context.db.schema.hasTable('client_contract_services'))) {
    // Weighted-burn pool: seed the single-member 1x pool the scope-resolution
    // rule resolves (the billing engine and bucket service read these tables).
    const poolTablesExist = await context.db.schema.hasTable('contract_line_buckets');
    if (poolTablesExist) {
      await tenantTable(context, 'contract_line_buckets')
        .insert({
          tenant: context.tenantId,
          bucket_id: configId,
          contract_line_id: planId,
          total_minutes: totalMinutes,
          overage_rate: overageRateCents,
          allow_rollover: allowRollover,
          billing_period: billingPeriod,
          covers_all_services: false,
        })
        .onConflict(['tenant', 'bucket_id'])
        .merge({
          total_minutes: totalMinutes,
          overage_rate: overageRateCents,
          allow_rollover: allowRollover,
          billing_period: billingPeriod,
        });
      await tenantTable(context, 'contract_line_bucket_services')
        .insert({
          tenant: context.tenantId,
          bucket_id: configId,
          service_id: serviceId,
          contract_line_id: planId,
          burn_multiplier: 1,
        })
        .onConflict(['tenant', 'bucket_id', 'service_id'])
        .merge({ burn_multiplier: 1 });
    }
    return { configId, serviceId };
  }

  const legacyClientContractServicesForOverlay = () => dynamicTenantTable(
    context,
    'client_contract_services as ccs',
    'ccs.tenant',
    'billing test helper reads legacy client_contract_services before facade metadata exists'
  );
  const legacyClientContractServiceConfigurationForOverlay = () => dynamicTenantTable(
    context,
    'client_contract_service_configuration',
    'tenant',
    'billing test helper writes legacy client_contract_service_configuration before facade metadata exists'
  );
  const legacyClientContractServiceBucketConfigForOverlay = () => dynamicTenantTable(
    context,
    'client_contract_service_bucket_config',
    'tenant',
    'billing test helper writes legacy client_contract_service_bucket_config before facade metadata exists'
  );

  const clientServicesQuery = legacyClientContractServicesForOverlay();
  tenantDb(context.db, context.tenantId).tenantJoin(
    clientServicesQuery,
    'client_contract_lines as ccl',
    'ccs.client_contract_line_id',
    'ccl.client_contract_line_id'
  );

  const clientServices = await clientServicesQuery
    .where({
      'ccl.contract_line_id': planId,
      'ccs.service_id': serviceId
    })
    .select<{ client_contract_service_id: string }[]>('ccs.client_contract_service_id');

  if (clientServices.length > 0) {
    const clientBucketColumns = await ensureClientContractBucketConfigColumns(context);
    const now = context.db.fn.now();

    for (const clientService of clientServices) {
      const existingClientBucketConfig = await legacyClientContractServiceConfigurationForOverlay()
        .where({
          client_contract_service_id: clientService.client_contract_service_id,
          configuration_type: 'Bucket'
        })
        .first<{ config_id: string }>('config_id');

      const clientConfigId = existingClientBucketConfig?.config_id ?? uuidv4();

      if (existingClientBucketConfig) {
        await legacyClientContractServiceConfigurationForOverlay()
          .where({
            config_id: clientConfigId
          })
          .update({
            configuration_type: 'Bucket',
            custom_rate: null,
            quantity: null,
            updated_at: now
          });
      } else {
        await legacyClientContractServiceConfigurationForOverlay().insert({
          tenant: context.tenantId,
          config_id: clientConfigId,
          client_contract_service_id: clientService.client_contract_service_id,
          configuration_type: 'Bucket',
          custom_rate: null,
          quantity: null,
          created_at: now,
          updated_at: now
        });
      }

      if (clientBucketColumns) {
        const clientBucketData: Record<string, unknown> = {
          tenant: context.tenantId,
          config_id: clientConfigId,
          billing_period: billingPeriod,
          overage_rate: overageRateCents,
          allow_rollover: allowRollover,
          created_at: now,
          updated_at: now
        };

        const clientBucketUpdate: Record<string, unknown> = {
          billing_period: clientBucketData.billing_period,
          overage_rate: clientBucketData.overage_rate,
          allow_rollover: clientBucketData.allow_rollover,
          updated_at: now
        };

        if (clientBucketColumns.total_minutes !== undefined) {
          clientBucketData.total_minutes = totalMinutes;
          clientBucketUpdate.total_minutes = totalMinutes;
        } else if (clientBucketColumns.total_hours !== undefined) {
          const totalHours = Math.round(totalMinutes / 60);
          clientBucketData.total_hours = totalHours;
          clientBucketUpdate.total_hours = totalHours;
        }

        await legacyClientContractServiceBucketConfigForOverlay()
          .insert(clientBucketData)
          .onConflict(['tenant', 'config_id'])
          .merge(clientBucketUpdate);
      }
    }
  }

  return { configId, serviceId };
}

export async function createBucketUsageRecord(
  context: BillingFixtureContext,
  options: CreateBucketUsageOptions
): Promise<string> {
  const usageColumns = await ensureBucketUsageColumns(context);

  if (!usageColumns) {
    throw new Error('bucket_usage table is unavailable');
  }

  const usageId = options.usageId ?? uuidv4();
  const contractLineId = options.contractLineId ?? options.planId;

  if (!contractLineId) {
    throw new Error('A contract line identifier is required to record bucket usage');
  }

  const record: Record<string, unknown> = {
    usage_id: usageId,
    tenant: context.tenantId,
    client_id: options.clientId,
    period_start: options.periodStart,
    period_end: options.periodEnd
  };

  if (usageColumns.minutes_used) {
    record.minutes_used = options.minutesUsed;
  } else if (usageColumns.hours_used) {
    record.hours_used = Math.round(options.minutesUsed / 60);
  }

  if (usageColumns.overage_minutes) {
    record.overage_minutes = options.overageMinutes ?? 0;
  } else if (usageColumns.overage_hours) {
    const overageHours = (options.overageMinutes ?? 0) / 60;
    record.overage_hours = Math.round(overageHours);
  }

  if (usageColumns.contract_line_id) {
    record.contract_line_id = contractLineId;
  }

  if (usageColumns.plan_id) {
    record.plan_id = options.planId ?? contractLineId;
  }

  if (usageColumns.service_catalog_id) {
    record.service_catalog_id = options.serviceId;
  } else if (usageColumns.service_id) {
    record.service_id = options.serviceId;
  }

  if (usageColumns.bucket_id) {
    record.bucket_id = options.bucketId;
  }

  const rolledOverColumn = usageColumns.rolled_over_minutes ? 'rolled_over_minutes' : usageColumns.rolled_over_hours ? 'rolled_over_hours' : null;

  if (rolledOverColumn) {
    record[rolledOverColumn] = options.rolledOverMinutes ?? 0;
  }

  await tenantTable(context, 'bucket_usage').insert(record);

  return usageId;
}
