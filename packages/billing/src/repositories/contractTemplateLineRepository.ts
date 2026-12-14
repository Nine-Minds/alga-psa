import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  resolveBillingCycleAlignmentForCompatibility,
  type BillingCycleAlignment,
} from '@alga-psa/shared/billingClients/billingCycleAlignmentCompatibility';
import {
  DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
  resolveRecurringAuthoringPolicy,
} from '@alga-psa/shared/billingClients/recurringAuthoringPolicy';
import { normalizeTemplateRecurringStorage } from '@alga-psa/shared/billingClients/recurrenceStorageModel';
import { hourlyMinutesOrNull } from '../lib/billing/compute/hourlyTerms';

type TenantScopedKnex = Knex | Knex.Transaction;

export class ContractTemplateLineNotFoundError extends Error {
  constructor(templateLineId: string) {
    super(`Template contract line ${templateLineId} not found`);
    this.name = 'ContractTemplateLineNotFoundError';
  }
}

export class ContractTemplateLineValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractTemplateLineValidationError';
  }
}

export interface ContractTemplateRecord {
  tenant: string;
  template_id: string;
  template_name: string;
  template_description: string | null;
  default_billing_frequency: string;
  template_status: string;
  template_metadata: Record<string, unknown> | null;
  currency_code: string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface CanonicalContractTemplateLine {
  tenant: string;
  template_id: string;
  template_line_id: string;
  template_line_name: string;
  contract_id: string;
  contract_line_id: string;
  contract_line_name: string;
  line_type: string;
  contract_line_type: string;
  billing_frequency: string;
  billing_timing: 'arrears' | 'advance';
  cadence_owner: 'client' | 'contract';
  display_order: number;
  custom_rate: number | null;
  base_rate: number | null;
  rate: number | null;
  enable_proration: boolean;
  billing_cycle_alignment: BillingCycleAlignment;
  invoice_line_description: string | null;
  invoice_line_subtitle: string | null;
  minimum_billable_time: number | null;
  round_up_to_nearest: number | null;
  service_category: string | null;
  is_active: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ContractTemplateWithLines extends ContractTemplateRecord {
  lines: CanonicalContractTemplateLine[];
}

export interface ListContractTemplatesOptions {
  page?: number;
  limit?: number;
  status?: string;
  search?: string;
}

export interface UpdateContractTemplateLineInput {
  template_line_name?: string;
  contract_line_name?: string;
  billing_frequency?: string;
  billing_timing?: 'arrears' | 'advance';
  cadence_owner?: 'client' | 'contract';
  custom_rate?: number | null;
  base_rate?: number | null;
  enable_proration?: boolean;
  billing_cycle_alignment?: BillingCycleAlignment;
  invoice_line_description?: string | null;
  invoice_line_subtitle?: string | null;
  minimum_billable_time?: number | null;
  round_up_to_nearest?: number | null;
  is_active?: boolean;
}

export interface UpdateContractTemplateLineResult {
  line: CanonicalContractTemplateLine;
  updatedFields: string[];
}

const normalizeInvoiceText = (value: unknown): string | null | undefined =>
  value === undefined ? undefined : typeof value === 'string' ? value.trim() || null : null;

function assertNonNegativeTemplateRate(value: unknown, label = 'Rate'): void {
  if (value === null || value === undefined) return;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw new ContractTemplateLineValidationError(`${label} must be zero or greater.`);
  }
}

export function buildCanonicalTemplateLineQuery(knex: TenantScopedKnex, tenant: string) {
  const db = tenantDb(knex, tenant);
  const query = db.table('contract_template_lines as lines');
  db.tenantJoin(
    query,
    'contract_template_line_fixed_config as fixed',
    'fixed.template_line_id',
    'lines.template_line_id',
    { type: 'left' },
  );
  return query.select([
    'lines.tenant',
    'lines.template_id',
    'lines.template_line_id',
    'lines.template_line_name',
    'lines.line_type',
    'lines.billing_frequency',
    'lines.billing_timing',
    'lines.cadence_owner',
    'lines.display_order',
    'lines.custom_rate',
    'lines.invoice_line_description',
    'lines.invoice_line_subtitle',
    'lines.minimum_billable_time',
    'lines.round_up_to_nearest',
    'lines.service_category',
    'lines.is_active',
    'lines.created_at',
    'lines.updated_at',
    'fixed.base_rate as fixed_base_rate',
    'fixed.enable_proration as fixed_enable_proration',
    'fixed.billing_cycle_alignment as fixed_billing_cycle_alignment',
  ]);
}

function mapCanonicalTemplateLineRow(row: any): CanonicalContractTemplateLine {
  const baseRate = row.fixed_base_rate != null ? Number(row.fixed_base_rate) : null;
  const effectiveCustomRate =
    row.custom_rate !== undefined && row.custom_rate !== null
      ? Number(row.custom_rate)
      : baseRate;
  const recurring = normalizeTemplateRecurringStorage({
    billing_timing: row.billing_timing,
    cadence_owner: row.cadence_owner,
  });
  const enableProration = Boolean(row.fixed_enable_proration ?? false);
  const billingCycleAlignment = resolveBillingCycleAlignmentForCompatibility({
    billingCycleAlignment: row.fixed_billing_cycle_alignment,
    enableProration,
  });
  const lineType = row.line_type ?? 'Fixed';

  return {
    tenant: row.tenant,
    template_id: row.template_id,
    template_line_id: row.template_line_id,
    template_line_name: row.template_line_name,
    contract_id: row.template_id,
    contract_line_id: row.template_line_id,
    contract_line_name: row.template_line_name,
    line_type: lineType,
    contract_line_type: lineType,
    billing_frequency: row.billing_frequency,
    billing_timing: recurring.billing_timing,
    cadence_owner: recurring.cadence_owner,
    display_order: row.display_order ?? 0,
    custom_rate: effectiveCustomRate,
    base_rate: lineType === 'Fixed' ? (baseRate ?? effectiveCustomRate) : null,
    rate: effectiveCustomRate,
    enable_proration: enableProration,
    billing_cycle_alignment: billingCycleAlignment,
    invoice_line_description: row.invoice_line_description ?? null,
    invoice_line_subtitle: row.invoice_line_subtitle ?? null,
    minimum_billable_time: hourlyMinutesOrNull(row.minimum_billable_time),
    round_up_to_nearest: hourlyMinutesOrNull(row.round_up_to_nearest),
    service_category: row.service_category ?? null,
    is_active: row.is_active ?? true,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapContractTemplateRow(row: any): ContractTemplateRecord {
  return {
    tenant: row.tenant,
    template_id: row.template_id,
    template_name: row.template_name,
    template_description: row.template_description ?? null,
    default_billing_frequency: row.default_billing_frequency,
    template_status: row.template_status,
    template_metadata: row.template_metadata ?? null,
    currency_code: row.currency_code,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function fetchContractTemplates(
  knex: TenantScopedKnex,
  tenant: string,
  options: ListContractTemplatesOptions = {},
): Promise<{ data: ContractTemplateRecord[]; total: number }> {
  const page = Math.max(1, options.page ?? 1);
  const limit = Math.min(100, Math.max(1, options.limit ?? 25));
  const offset = (page - 1) * limit;

  const applyFilters = (query: Knex.QueryBuilder) => {
    if (options.status) {
      query.where('template_status', options.status);
    }
    if (options.search?.trim()) {
      const pattern = `%${options.search.trim()}%`;
      query.andWhere((builder) => {
        builder
          .whereILike('template_name', pattern)
          .orWhereILike('template_description', pattern);
      });
    }
    return query;
  };

  const dataQuery = applyFilters(tenantDb(knex, tenant).table('contract_templates'))
    .select([
      'tenant',
      'template_id',
      'template_name',
      'template_description',
      'default_billing_frequency',
      'template_status',
      'template_metadata',
      'currency_code',
      'created_at',
      'updated_at',
    ])
    .orderBy('template_name', 'asc')
    .limit(limit)
    .offset(offset);

  const countQuery = applyFilters(tenantDb(knex, tenant).table('contract_templates')).count('* as count');

  const [rows, [{ count }]] = await Promise.all([dataQuery, countQuery]);
  return {
    data: rows.map(mapContractTemplateRow),
    total: Number.parseInt(String(count ?? 0), 10) || 0,
  };
}

export async function fetchContractTemplateLines(
  knex: TenantScopedKnex,
  tenant: string,
  templateId: string,
): Promise<CanonicalContractTemplateLine[]> {
  const rows = await buildCanonicalTemplateLineQuery(knex, tenant)
    .where('lines.template_id', templateId)
    .orderBy('lines.display_order', 'asc');
  return rows.map(mapCanonicalTemplateLineRow);
}

export async function fetchContractTemplateById(
  knex: TenantScopedKnex,
  tenant: string,
  templateId: string,
): Promise<ContractTemplateWithLines | null> {
  const row = await tenantDb(knex, tenant)
    .table('contract_templates')
    .where('template_id', templateId)
    .first();
  if (!row) {
    return null;
  }
  const lines = await fetchContractTemplateLines(knex, tenant, templateId);
  return {
    ...mapContractTemplateRow(row),
    lines,
  };
}

export async function fetchContractTemplateLineById(
  knex: TenantScopedKnex,
  tenant: string,
  templateId: string,
  templateLineId: string,
): Promise<CanonicalContractTemplateLine | null> {
  const row = await buildCanonicalTemplateLineQuery(knex, tenant)
    .where('lines.template_id', templateId)
    .where('lines.template_line_id', templateLineId)
    .first();
  return row ? mapCanonicalTemplateLineRow(row) : null;
}

/**
 * Canonical transactional write path for contract template lines shared by
 * both the template editor (`updateContractLine` / `updateContractLineRate`)
 * and the REST API (`/api/v1/contract-templates/{templateId}/lines/{templateLineId}`).
 *
 * Strictly reads and writes `contract_template_lines` and
 * `contract_template_line_fixed_config` — never `contract_lines`.
 */
export async function updateContractTemplateLineInTransaction(
  trx: TenantScopedKnex,
  tenant: string,
  templateId: string | null,
  templateLineId: string,
  input: UpdateContractTemplateLineInput,
): Promise<UpdateContractTemplateLineResult> {
  let lookup = tenantDb(trx, tenant)
    .table('contract_template_lines')
    .where('template_line_id', templateLineId);
  if (templateId !== null) {
    lookup = lookup.where('template_id', templateId);
  }
  const existingTemplateLine = await lookup.first();
  if (!existingTemplateLine) {
    throw new ContractTemplateLineNotFoundError(templateLineId);
  }

  const lineType = existingTemplateLine.line_type ?? 'Fixed';
  const isFixed = lineType === 'Fixed';

  if (
    input.template_line_name !== undefined &&
    input.contract_line_name !== undefined &&
    input.template_line_name !== input.contract_line_name
  ) {
    throw new ContractTemplateLineValidationError(
      'template_line_name and contract_line_name must match when both are provided.',
    );
  }

  if (
    input.base_rate !== undefined &&
    input.custom_rate !== undefined &&
    input.base_rate !== input.custom_rate
  ) {
    throw new ContractTemplateLineValidationError(
      'base_rate and custom_rate must match when both are provided.',
    );
  }

  const hasRateUpdate = input.base_rate !== undefined || input.custom_rate !== undefined;
  const requestedRate = input.base_rate !== undefined ? input.base_rate : input.custom_rate;
  assertNonNegativeTemplateRate(requestedRate, input.base_rate !== undefined ? 'Base rate' : 'Rate');

  if (
    !isFixed &&
    (input.base_rate !== undefined ||
      input.enable_proration !== undefined ||
      input.billing_cycle_alignment !== undefined)
  ) {
    throw new ContractTemplateLineValidationError(
      'Fixed-line settings (base_rate, enable_proration, billing_cycle_alignment) are only supported on Fixed contract template lines.',
    );
  }

  const existingFixedConfig = isFixed
    ? await tenantDb(trx, tenant)
        .table('contract_template_line_fixed_config')
        .where('template_line_id', templateLineId)
        .first()
    : null;

  const templatePatch: Record<string, unknown> = {};
  const updatedFields: string[] = [];

  const requestedName =
    input.template_line_name !== undefined ? input.template_line_name : input.contract_line_name;
  if (requestedName !== undefined) {
    templatePatch.template_line_name = requestedName;
    updatedFields.push('template_line_name');
  }
  if (input.billing_frequency !== undefined) {
    templatePatch.billing_frequency = input.billing_frequency;
    updatedFields.push('billing_frequency');
  }
  if (input.is_active !== undefined) {
    templatePatch.is_active = input.is_active;
    updatedFields.push('is_active');
  }
  if (input.invoice_line_description !== undefined) {
    templatePatch.invoice_line_description = normalizeInvoiceText(input.invoice_line_description);
    updatedFields.push('invoice_line_description');
  }
  if (input.invoice_line_subtitle !== undefined) {
    templatePatch.invoice_line_subtitle = normalizeInvoiceText(input.invoice_line_subtitle);
    updatedFields.push('invoice_line_subtitle');
  }
  if (input.minimum_billable_time !== undefined) {
    templatePatch.minimum_billable_time = input.minimum_billable_time;
    updatedFields.push('minimum_billable_time');
  }
  if (input.round_up_to_nearest !== undefined) {
    templatePatch.round_up_to_nearest = input.round_up_to_nearest;
    updatedFields.push('round_up_to_nearest');
  }
  if (hasRateUpdate) {
    templatePatch.custom_rate = requestedRate ?? null;
    updatedFields.push('custom_rate');
  }

  const wantsPolicyResolution =
    input.cadence_owner !== undefined ||
    input.billing_timing !== undefined ||
    input.enable_proration !== undefined ||
    input.billing_cycle_alignment !== undefined;

  const resolvedPolicy = wantsPolicyResolution
    ? resolveRecurringAuthoringPolicy({
        lineType,
        cadenceOwner: input.cadence_owner,
        fallbackCadenceOwner: existingTemplateLine.cadence_owner ?? DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
        billingTiming: input.billing_timing,
        fallbackBillingTiming: existingTemplateLine.billing_timing,
        enableProration: input.enable_proration ?? Boolean(existingFixedConfig?.enable_proration ?? false),
        billingCycleAlignment: input.billing_cycle_alignment,
        fallbackBillingCycleAlignment:
          input.billing_cycle_alignment === undefined && input.enable_proration !== undefined
            ? undefined
            : existingFixedConfig?.billing_cycle_alignment,
      })
    : null;

  if (resolvedPolicy && (input.cadence_owner !== undefined || input.billing_timing !== undefined)) {
    templatePatch.cadence_owner = resolvedPolicy.cadenceOwner;
    templatePatch.billing_timing = resolvedPolicy.billingTiming;
    if (input.cadence_owner !== undefined) updatedFields.push('cadence_owner');
    if (input.billing_timing !== undefined) updatedFields.push('billing_timing');
  }

  const now = trx.fn.now();

  if (Object.keys(templatePatch).length > 0) {
    await tenantDb(trx, tenant)
      .table('contract_template_lines')
      .where({ template_line_id: templateLineId })
      .update({ ...templatePatch, updated_at: now });
  }

  const shouldUpsertFixedConfig =
    isFixed &&
    (hasRateUpdate ||
      input.enable_proration !== undefined ||
      input.billing_cycle_alignment !== undefined);

  if (shouldUpsertFixedConfig) {
    const nextEnableProration =
      resolvedPolicy?.enableProration ?? Boolean(existingFixedConfig?.enable_proration ?? false);
    const nextAlignment =
      resolvedPolicy?.billingCycleAlignment ??
      resolveBillingCycleAlignmentForCompatibility({
        billingCycleAlignment: existingFixedConfig?.billing_cycle_alignment,
        enableProration: nextEnableProration,
      });
    const nextBaseRate = hasRateUpdate
      ? (requestedRate ?? null)
      : existingFixedConfig?.base_rate != null
        ? Number(existingFixedConfig.base_rate)
        : existingTemplateLine.custom_rate != null
          ? Number(existingTemplateLine.custom_rate)
          : null;

    await tenantDb(trx, tenant)
      .table('contract_template_line_fixed_config')
      .insert({
        tenant,
        template_line_id: templateLineId,
        base_rate: nextBaseRate,
        enable_proration: nextEnableProration,
        billing_cycle_alignment: nextAlignment,
        created_at: now,
        updated_at: now,
      })
      .onConflict(['tenant', 'template_line_id'])
      .merge({
        base_rate: nextBaseRate,
        enable_proration: nextEnableProration,
        billing_cycle_alignment: nextAlignment,
        updated_at: now,
      });

    if (input.base_rate !== undefined || hasRateUpdate) updatedFields.push('base_rate');
    if (input.enable_proration !== undefined) updatedFields.push('enable_proration');
    if (input.billing_cycle_alignment !== undefined || input.enable_proration !== undefined) {
      updatedFields.push('billing_cycle_alignment');
    }
  }

  const resolvedTemplateId = templateId ?? String(existingTemplateLine.template_id);
  const updated = await fetchContractTemplateLineById(trx, tenant, resolvedTemplateId, templateLineId);
  if (!updated) {
    throw new ContractTemplateLineNotFoundError(templateLineId);
  }

  return {
    line: updated,
    updatedFields: Array.from(new Set(updatedFields)),
  };
}
