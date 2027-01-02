// server/src/lib/actions/contractLineMappingActions.ts
'use server'

import { ensureTemplateBucketMembershipConfiguration } from '@alga-psa/shared/billingClients/ensureContractLineServiceConfiguration';

import { readStoredHourlyRate } from '../lib/contractLineServiceConfigPolicy';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import { listIgnoredBundledServiceRates } from '@alga-psa/shared/billingClients/bundledServiceRateRule';
import { resolveContractLineDisplayKinds, resolveTemplateLineDisplayKinds } from '../services/prepaidBlockConfigService';
import { snapshotContractLinePrepaidBlockToTemplateLine } from '@alga-psa/shared/billingClients/templateClone';
import ContractLineMapping from '../models/contractLineMapping';
import { IContractLineMapping } from '@alga-psa/types';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { getAnalyticsAsync } from '../lib/authHelpers';
import { assertLiveLineMatchesTemplateCurrency } from '@alga-psa/shared/billingClients/templateAmounts';
import { resolveCadenceOwner } from '@alga-psa/shared/billingClients/recurringTiming';
import { loadLineCycleOverrides } from '@alga-psa/shared/billingClients/billingProfileCadence';
import { resolveBillingCycleAlignmentForCompatibility } from '@alga-psa/shared/billingClients/billingCycleAlignmentCompatibility';
import { fetchContractTemplateLines } from '../repositories/contractTemplateLineRepository';
import {
  DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
  resolveRecurringAuthoringPolicy,
} from '@alga-psa/shared/billingClients/recurringAuthoringPolicy';
import { normalizeLiveRecurringStorage, normalizeRecurringStorageForLineType } from '@alga-psa/shared/billingClients/recurrenceStorageModel';
import { isContractLineTimingNotAllowedError } from '@alga-psa/shared/billingClients/contractLineTimingRule';
import { isClientCadenceFrequencyNotAllowedError, type DivergentFrequencyResolution } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { isProtectedContractLineCadenceError } from '../lib/billing/contractLineUpdate';
import { clientCadenceFrequencyActionError } from '../lib/billing/clientCadenceFrequencyActionError';
import { toDateOnly } from '../lib/billing/dateOnly';
import { assertContractLineMutationAuthorized, ContractScopeError } from '../lib/billing/contractAuthorization';
import { assertContractClientScope } from '../lib/billing/contractLineClientScope';

import { withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { actionError, permissionError, getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

type TenantScopedKnex = Knex | Knex.Transaction;
export type ContractLineMappingActionError = ActionMessageError | ActionPermissionError;

class ContractLineMappingDomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractLineMappingDomainError';
  }
}

function contractLineMappingActionErrorFrom(error: unknown): ContractLineMappingActionError | null {
  if (isProtectedContractLineCadenceError(error)) {
    return actionError((error as Error).message, 'msp/contracts:contractLines.errors.protectedCadenceOwner');
  }
  if (isClientCadenceFrequencyNotAllowedError(error)) {
    return clientCadenceFrequencyActionError(error);
  }
  if (isContractLineTimingNotAllowedError(error)) {
    return actionError(error.message, 'msp/contract-lines:errors.line.advanceTimingNotAllowed');
  }

  if (error instanceof ContractLineMappingDomainError || error instanceof ContractScopeError) {
    if (error.message.startsWith('Permission denied:')) {
      return permissionError(error.message, getActionErrorMessageKey(error));
    }
    return actionError(error.message);
  }

  if (error instanceof Error && error.message.startsWith('Permission denied:')) {
    return permissionError(error.message, getActionErrorMessageKey(error));
  }

  if (error instanceof Error) {
    if (error.message.startsWith('Base contract line') && error.message.includes('not found')) {
      return actionError('The selected contract line is no longer available. Please refresh and try again.', 'msp/contract-lines:errors.line.unavailable');
    }
    if (error.message.startsWith('Template contract line') && error.message.includes('not found')) {
      return actionError('The selected template line is no longer available. Please refresh and try again.', 'msp/contract-lines:errors.templateLine.unavailable');
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected contract line values is invalid. Please refresh and try again.', 'msp/contract-lines:errors.line.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required contract line field: ${dbError.column}.`,
          'msp/contract-lines:errors.line.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required contract line field.', 'msp/contract-lines:errors.line.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected contract or contract line no longer exists. Please refresh and try again.', 'msp/contract-lines:errors.line.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('This contract line is already associated with the selected contract.', 'msp/contract-lines:errors.mapping.duplicate');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the contract line values is not allowed. Please review the form and try again.', 'msp/contract-lines:errors.line.notAllowed');
  }

  return null;
}

function tenantScopedTable(
  conn: TenantScopedKnex,
  tenant: string,
  table: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

async function isTemplateContract(knex: TenantScopedKnex, tenant: string, contractId: string): Promise<boolean> {
  const record = await tenantScopedTable(knex, tenant, 'contract_templates')
    .where({ template_id: contractId })
    .first();
  return Boolean(record);
}

async function assertContractIsAuthorable(
  trx: Knex.Transaction,
  tenant: string,
  contractId: string,
): Promise<void> {
  const contract = await tenantScopedTable(trx, tenant, 'contracts')
    .where({ contract_id: contractId })
    .first('is_system_managed_default');
  if (contract?.is_system_managed_default === true) {
    throw new ContractLineMappingDomainError('System-managed default contracts are attribution-only; contract-line authoring is disabled.');
  }
}

function normalizeContractLineMapping<T extends Partial<IContractLineMapping>>(
  line: T,
): T & Pick<IContractLineMapping, 'cadence_owner' | 'billing_timing'> {
  return normalizeLiveRecurringStorage(line);
}

function normalizeDetailedContractLine<
  T extends {
    cadence_owner?: IContractLineMapping['cadence_owner'] | null;
    billing_timing?: IContractLineMapping['billing_timing'] | null;
    start_date?: string | Date | null;
    end_date?: string | Date | null;
  },
>(
  line: T,
): T & Pick<IContractLineMapping, 'cadence_owner' | 'billing_timing'> {
  const normalized = normalizeLiveRecurringStorage(line);
  return {
    ...normalized,
    ...('start_date' in line ? { start_date: toDateOnly(line.start_date) } : {}),
    ...('end_date' in line ? { end_date: toDateOnly(line.end_date) } : {}),
  } as T & Pick<IContractLineMapping, 'cadence_owner' | 'billing_timing'>;
}

type DetailedContractLineResultRow =
  Record<string, unknown> & {
    cadence_owner?: IContractLineMapping['cadence_owner'] | null;
    billing_timing?: IContractLineMapping['billing_timing'] | null;
    billing_profile_id?: string | null;
  };

export async function ensureTemplateLineSnapshot(
  knex: TenantScopedKnex,
  tenant: string,
  templateId: string,
  contractLineId: string,
  customRate?: number
): Promise<void> {
  const contractLine = await tenantScopedTable(knex, tenant, 'contract_lines')
    .where({ contract_line_id: contractLineId })
    .first();

  if (!contractLine) {
    throw new ContractLineMappingDomainError(`Base contract line ${contractLineId} not found for tenant ${tenant}`);
  }
  try {
    await assertLiveLineMatchesTemplateCurrency(knex as any, tenant, templateId, contractLineId);
  } catch (error) {
    throw new ContractLineMappingDomainError((error as Error).message);
  }

  const now = new Date().toISOString();
  // LEVERAGE: pattern recurring-storage-copy — copy sites each re-derive (billing_timing, cadence_owner) from the source row; a shared copy helper would remove the repeated per-site normalization
  const contractRecurringStorage = normalizeRecurringStorageForLineType(contractLine, contractLine.contract_line_type);

  // All terms columns are now stored directly on contract_lines
  await tenantScopedTable(knex, tenant, 'contract_template_lines')
    .insert({
      tenant,
      template_line_id: contractLine.contract_line_id,
      template_id: templateId,
      template_line_name: contractLine.contract_line_name,
      description: contractLine.description ?? null,
      invoice_line_description: contractLine.invoice_line_description ?? null,
      invoice_line_subtitle: contractLine.invoice_line_subtitle ?? null,
      billing_frequency: contractLine.billing_frequency,
      line_type: contractLine.contract_line_type ?? null,
      service_category: contractLine.service_category ?? null,
      is_active: contractLine.is_active ?? true,
      enable_overtime: contractLine.enable_overtime ?? false,
      overtime_rate: contractLine.overtime_rate ?? null,
      overtime_threshold: contractLine.overtime_threshold ?? null,
      enable_after_hours_rate: contractLine.enable_after_hours_rate ?? false,
      after_hours_multiplier: contractLine.after_hours_multiplier ?? null,
      minimum_billable_time: contractLine.minimum_billable_time ?? null,
      round_up_to_nearest: contractLine.round_up_to_nearest ?? null,
      billing_timing: contractRecurringStorage.billing_timing,
      cadence_owner: contractRecurringStorage.cadence_owner,
      created_at: contractLine.created_at ?? now,
      updated_at: now,
    })
    .onConflict(['tenant', 'template_line_id'])
    .merge({
      template_id: templateId,
      template_line_name: contractLine.contract_line_name,
      description: contractLine.description ?? null,
      invoice_line_description: contractLine.invoice_line_description ?? null,
      invoice_line_subtitle: contractLine.invoice_line_subtitle ?? null,
      billing_frequency: contractLine.billing_frequency,
      line_type: contractLine.contract_line_type ?? null,
      service_category: contractLine.service_category ?? null,
      is_active: contractLine.is_active ?? true,
      enable_overtime: contractLine.enable_overtime ?? false,
      overtime_rate: contractLine.overtime_rate ?? null,
      overtime_threshold: contractLine.overtime_threshold ?? null,
      enable_after_hours_rate: contractLine.enable_after_hours_rate ?? false,
      after_hours_multiplier: contractLine.after_hours_multiplier ?? null,
      minimum_billable_time: contractLine.minimum_billable_time ?? null,
      round_up_to_nearest: contractLine.round_up_to_nearest ?? null,
      billing_timing: contractRecurringStorage.billing_timing,
      cadence_owner: contractRecurringStorage.cadence_owner,
      updated_at: now,
    });

  // Prepaid Block overlay (Hourly line + config row) rides along with the template line.
  // LEVERAGE: pattern template-line-clone — this snapshot duplicates repositories/contractLineRepository.ts ensureTemplateLineSnapshot; the prepaid copy is shared via shared/billingClients/templateClone.ts so the two cannot drift.
  await snapshotContractLinePrepaidBlockToTemplateLine(knex, tenant, contractLineId, contractLineId);

  const services = await tenantScopedTable(knex, tenant, 'contract_line_services')
    .where({ contract_line_id: contractLineId });

  for (const service of services) {
    const templateService = await tenantScopedTable(knex, tenant, 'contract_template_services')
      .where({
        contract_line_id: contractLineId,
        service_id: service.service_id,
      })
      .first();

    await tenantScopedTable(knex, tenant, 'contract_template_line_services')
      .insert({
        tenant,
        template_line_id: contractLineId,
        service_id: service.service_id,
        quantity: templateService?.default_quantity ?? service.quantity ?? null,
        custom_rate: service.custom_rate ?? null,
        notes: templateService?.notes ?? null,
        display_order: templateService?.display_order ?? 0,
        created_at: templateService?.created_at ?? now,
        updated_at: now,
      })
      .onConflict(['tenant', 'template_line_id', 'service_id'])
      .merge({
        quantity: templateService?.default_quantity ?? service.quantity ?? null,
        custom_rate: service.custom_rate ?? null,
        notes: templateService?.notes ?? null,
        display_order: templateService?.display_order ?? 0,
        updated_at: now,
      });
  }

  const configs = await tenantScopedTable(knex, tenant, 'contract_line_service_configuration')
    .where({ contract_line_id: contractLineId });

  const poolOnlyConfigIds = new Set<string>();
  for (const config of configs) {
    if (config.usage_pool_only) poolOnlyConfigIds.add(config.config_id);
    await tenantScopedTable(knex, tenant, 'contract_template_line_service_configuration')
      .insert({
        tenant,
        config_id: config.config_id,
        template_line_id: contractLineId,
        service_id: config.service_id,
        configuration_type: config.configuration_type,
        ...(config.usage_pool_only ? { usage_pool_only: true } : {}),
        ...(config.bucket_membership_only ? { bucket_membership_only: true } : {}),
        custom_rate: config.custom_rate ?? null,
        quantity: config.quantity ?? null,
        created_at: config.created_at ?? now,
        updated_at: now,
      })
      .onConflict(['tenant', 'config_id'])
      .merge({
        template_line_id: contractLineId,
        service_id: config.service_id,
        configuration_type: config.configuration_type,
        usage_pool_only: config.usage_pool_only ?? false,
        bucket_membership_only: config.bucket_membership_only ?? false,
        custom_rate: config.custom_rate ?? null,
        quantity: config.quantity ?? null,
        updated_at: now,
      });
  }

  if (contractLine.contract_line_type === 'Bucket') {
    for (const service of services) {
      await ensureTemplateBucketMembershipConfiguration(knex, tenant, contractLineId, service.service_id);
    }
  }

  // Weighted-burn pools: snapshot the line's FULL pool configuration (scope
  // including catch-all, multi-member membership, per-service multipliers,
  // after-hours rule, schedule reference) into the template pool tables. The
  // template bucket_id is a first-class identifier inside the template — it is
  // NEVER written into a config-id-keyed table, because those FKs expect base
  // configuration ids. Runs even when no legacy configuration rows exist
  // (flag-on pools have none).
  const pools = await tenantScopedTable(knex, tenant, 'contract_line_buckets')
    .where({ contract_line_id: contractLineId });

  for (const pool of pools) {
    await tenantScopedTable(knex, tenant, 'contract_template_line_buckets')
      .insert({
        tenant,
        bucket_id: pool.bucket_id,
        template_line_id: contractLineId,
        bucket_name: pool.bucket_name ?? null,
        total_minutes: pool.total_minutes,
        overage_rate: pool.overage_rate ?? 0,
        allow_rollover: pool.allow_rollover,
        billing_period: pool.billing_period ?? 'monthly',
        after_hours_multiplier: pool.after_hours_multiplier ?? null,
        business_hours_schedule_id: pool.business_hours_schedule_id ?? null,
        covers_all_services: pool.covers_all_services,
        created_at: now,
        updated_at: now,
      })
      .onConflict(['tenant', 'bucket_id'])
      .merge({
        template_line_id: contractLineId,
        bucket_name: pool.bucket_name ?? null,
        total_minutes: pool.total_minutes,
        overage_rate: pool.overage_rate ?? 0,
        allow_rollover: pool.allow_rollover,
        billing_period: pool.billing_period ?? 'monthly',
        after_hours_multiplier: pool.after_hours_multiplier ?? null,
        business_hours_schedule_id: pool.business_hours_schedule_id ?? null,
        covers_all_services: pool.covers_all_services,
        updated_at: now,
      });

    const poolMembers = await tenantScopedTable(knex, tenant, 'contract_line_bucket_services')
      .where({ bucket_id: pool.bucket_id });

    for (const member of poolMembers) {
      await tenantScopedTable(knex, tenant, 'contract_template_line_bucket_services')
        .insert({
          tenant,
          bucket_id: pool.bucket_id,
          template_line_id: contractLineId,
          service_id: member.service_id,
          burn_multiplier: member.burn_multiplier ?? 1,
          created_at: now,
          updated_at: now,
        })
        .onConflict(['tenant', 'bucket_id', 'service_id'])
        .merge({
          template_line_id: contractLineId,
          burn_multiplier: member.burn_multiplier ?? 1,
          updated_at: now,
        });
    }
  }

  if (configs.length > 0) {
    const configIds = (configs as any[]).map((c: any) => c.config_id);

    // Per-seat services: carry the pricing basis (and the unit rate the line
    // currently bills, unless it follows the catalog) onto the template so a
    // contract created from it stays per-seat. Bundle services keep no row.
    const unitFixedConfigs = await tenantScopedTable(knex, tenant, 'contract_line_service_fixed_config')
      .whereIn('config_id', configIds)
      .where({ pricing_basis: 'unit' });

    for (const fixed of unitFixedConfigs) {
      const unitRate = fixed.rate_provenance === 'inherited' ? null : (fixed.base_rate ?? null);
      await tenantScopedTable(knex, tenant, 'contract_template_line_service_fixed_config')
        .insert({
          tenant,
          config_id: fixed.config_id,
          base_rate: unitRate,
          pricing_basis: 'unit',
          created_at: fixed.created_at ?? now,
          updated_at: now,
        })
        .onConflict(['tenant', 'config_id'])
        .merge({
          base_rate: unitRate,
          pricing_basis: 'unit',
          updated_at: now,
        });
    }

    const hourlyConfigs = await tenantScopedTable(knex, tenant, 'contract_line_service_hourly_config')
      .whereIn('config_id', configIds);

    const hourlyCore = await tenantScopedTable(knex, tenant, 'contract_line_service_hourly_configs')
      .whereIn('config_id', configIds)
      .select('config_id', 'hourly_rate', 'hourly_rate_explicit_zero',
        'minimum_billable_time', 'round_up_to_nearest') as Array<{
          config_id: string;
          hourly_rate: number | string | null;
          hourly_rate_explicit_zero: boolean;
          minimum_billable_time: number;
          round_up_to_nearest: number;
        }>;
    const hourlyCoreById = new Map(hourlyCore.map((row) => [row.config_id, row]));
    const termsById = new Map<string, typeof hourlyConfigs[number]>(
      hourlyConfigs.map((row: { config_id: string }) => [row.config_id, row]),
    );
    for (const configId of new Set([...termsById.keys(), ...hourlyCoreById.keys()])) {
      const hourly = termsById.get(configId);
      const core = hourlyCoreById.get(configId);
      const rate = readStoredHourlyRate(core?.hourly_rate, core?.hourly_rate_explicit_zero);
      const rateFields = core ? { hourly_rate: rate, hourly_rate_explicit_zero: rate === 0 } : {};

      await tenantScopedTable(knex, tenant, 'contract_template_line_service_hourly_config')
        .insert({
          tenant,
          config_id: configId,
          ...rateFields,
          minimum_billable_time: core?.minimum_billable_time ?? hourly?.minimum_billable_time ?? 0,
          round_up_to_nearest: core?.round_up_to_nearest ?? hourly?.round_up_to_nearest ?? 0,
          enable_overtime: hourly?.enable_overtime,
          overtime_rate: hourly?.overtime_rate,
          overtime_threshold: hourly?.overtime_threshold,
          enable_after_hours_rate: hourly?.enable_after_hours_rate,
          after_hours_multiplier: hourly?.after_hours_multiplier,
          created_at: hourly?.created_at ?? now,
          updated_at: now,
        })
        .onConflict(['tenant', 'config_id'])
        .merge({
          ...rateFields,
          minimum_billable_time: core?.minimum_billable_time ?? hourly?.minimum_billable_time ?? 0,
          round_up_to_nearest: core?.round_up_to_nearest ?? hourly?.round_up_to_nearest ?? 0,
          enable_overtime: hourly?.enable_overtime,
          overtime_rate: hourly?.overtime_rate,
          overtime_threshold: hourly?.overtime_threshold,
          enable_after_hours_rate: hourly?.enable_after_hours_rate,
          after_hours_multiplier: hourly?.after_hours_multiplier,
          updated_at: now,
        });
    }

    const usageConfigs = await tenantScopedTable(knex, tenant, 'contract_line_service_usage_config')
      .whereIn('config_id', configIds);

    for (const usage of usageConfigs) {
      const fallbackTerms = poolOnlyConfigIds.has(usage.config_id)
        ? { base_rate: usage.base_rate, minimum_usage: usage.minimum_usage }
        : {};
      await tenantScopedTable(knex, tenant, 'contract_template_line_service_usage_config')
        .insert({
          tenant,
          config_id: usage.config_id,
          unit_of_measure: usage.unit_of_measure,
          ...fallbackTerms,
          enable_tiered_pricing: usage.enable_tiered_pricing,
          created_at: usage.created_at ?? now,
          updated_at: now,
        })
        .onConflict(['tenant', 'config_id'])
        .merge({
          unit_of_measure: usage.unit_of_measure,
          ...fallbackTerms,
          enable_tiered_pricing: usage.enable_tiered_pricing,
          updated_at: now,
        });
    }
  }

  const defaults = await tenantScopedTable(knex, tenant, 'contract_line_service_defaults')
    .where({ contract_line_id: contractLineId });

  for (const def of defaults) {
    await tenantScopedTable(knex, tenant, 'contract_template_line_defaults')
      .insert({
        tenant,
        default_id: def.default_id,
        template_line_id: contractLineId,
        service_id: def.service_id,
        line_type: def.line_type ?? null,
        default_tax_behavior: def.default_tax_behavior ?? null,
        metadata: def.metadata ?? null,
        created_at: def.created_at ?? now,
        updated_at: now,
      })
      .onConflict(['tenant', 'default_id'])
      .merge({
        template_line_id: contractLineId,
        service_id: def.service_id,
        line_type: def.line_type ?? null,
        default_tax_behavior: def.default_tax_behavior ?? null,
        metadata: def.metadata ?? null,
        updated_at: now,
      });
  }

  // After migration 20251028120000, contract_line_fixed_config was merged into contract_lines
  // Read fixed config data directly from contract_lines
  if (contractLine.contract_line_type === 'Fixed') {
    await tenantScopedTable(knex, tenant, 'contract_template_line_fixed_config')
      .insert({
        tenant,
        template_line_id: contractLineId,
        base_rate: contractLine.custom_rate ?? null,
        enable_proration: contractLine.enable_proration ?? false,
        billing_cycle_alignment: resolveBillingCycleAlignmentForCompatibility({
          billingCycleAlignment: contractLine.billing_cycle_alignment,
          enableProration: contractLine.enable_proration,
        }),
        created_at: contractLine.created_at ?? now,
        updated_at: now,
      })
      .onConflict(['tenant', 'template_line_id'])
      .merge({
        base_rate: contractLine.custom_rate ?? null,
        enable_proration: contractLine.enable_proration ?? false,
        billing_cycle_alignment: resolveBillingCycleAlignmentForCompatibility({
          billingCycleAlignment: contractLine.billing_cycle_alignment,
          enableProration: contractLine.enable_proration,
        }),
        updated_at: now,
      });
  }

  // Terms columns are now stored directly on contract_lines and contract_template_lines
  // No separate terms table needed after migration 20251028120000
}

/**
 * Retrieve all contract line mappings for a contract.
 * After migration 20251028090000, data is stored directly in contract_lines/contract_template_lines.
 */
export const getContractLineMappings = withAuth(async (user, { tenant }, contractId: string): Promise<IContractLineMapping[] | ContractLineMappingActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      if (!await hasPermission(user, 'billing', 'read', trx)) {
        throw new ContractLineMappingDomainError('Permission denied: Cannot read contract line mappings');
      }

      const template = await isTemplateContract(trx, tenant, contractId);
      if (template) {
        // Query contract_template_lines directly (mapping data now inlined)
        const rows = await tenantScopedTable(trx, tenant, 'contract_template_lines')
          .where({ template_id: contractId })
          .select({
            tenant: 'tenant',
            contract_id: 'template_id',
            contract_line_id: 'template_line_id',
            display_order: 'display_order',
            custom_rate: 'custom_rate',
            cadence_owner: 'cadence_owner',
            created_at: 'created_at',
          });

        return (rows as any[]).map((row: any) => normalizeContractLineMapping(row as IContractLineMapping));
      }

      const rows = await ContractLineMapping.getByContractId(contractId);
      return rows.map((row) => normalizeContractLineMapping(row));
    });
  } catch (error) {
    console.error(`Error fetching contract line mappings for contract ${contractId}:`, error);
    const expected = contractLineMappingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Retrieve detailed contract line mappings for a contract.
 * After migration 20251028090000, data is stored directly in contract_lines/contract_template_lines.
 */
export const getDetailedContractLines = withAuth(async (user, { tenant }, contractId: string): Promise<any[] | ContractLineMappingActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      if (!await hasPermission(user, 'billing', 'read', trx)) {
        throw new ContractLineMappingDomainError('Permission denied: Cannot read detailed contract lines');
      }

      const template = await isTemplateContract(trx, tenant, contractId);
      if (template) {
        const rows = await fetchContractTemplateLines(trx, tenant, contractId);
        const templateDisplayKinds = await resolveTemplateLineDisplayKinds(
          trx,
          tenant,
          rows.map((row) => ({
            contract_line_id: String(row.contract_line_id),
            contract_line_type: String(row.contract_line_type),
          })),
        );
        return rows.map((row) => ({
          ...normalizeDetailedContractLine(row),
          is_custom: false,
          default_rate: row.base_rate,
          location_id: null,
          billing_profile_id: null,
          display_kind: templateDisplayKinds.get(String(row.contract_line_id)) ?? row.contract_line_type,
        }));
      }

      const rows = await ContractLineMapping.getDetailedContractLines(contractId) as unknown as DetailedContractLineResultRow[];
      // Derived label kind ('PrepaidBlock' for Hourly lines with a block config); the stored type is untouched.
      const displayKinds = await resolveContractLineDisplayKinds(
        trx,
        tenant,
        rows.map((row) => ({
          contract_line_id: String(row.contract_line_id),
          contract_line_type: String(row.contract_line_type),
        })),
      );
      const cycleOverrides = await loadLineCycleOverrides(trx, tenant, {
        contractLineIds: rows.map((row) => String(row.contract_line_id)),
        includeContractCadence: true,
      });
      // Member prices billing ignores today, for the line notice.
      const ignoredRates = await listIgnoredBundledServiceRates(
        trx,
        tenant,
        rows.filter((row) => (row as { is_active?: boolean | null }).is_active !== false)
          .map((row) => String(row.contract_line_id)),
      );
      return rows.map((row) => ({
        ...normalizeDetailedContractLine(row),
        // Set only when the line's billing profile bills on its own cycle; for a
        // contract-cadence line, the cycle it would bill on the client's schedule.
        profile_billing_cycle: cycleOverrides.get(String(row.contract_line_id)) ?? null,
        display_kind: displayKinds.get(String(row.contract_line_id)) ?? row.contract_line_type,
        ignored_member_rates: ignoredRates.get(String(row.contract_line_id)) ?? [],
      }));
    });
  } catch (error) {
    console.error(`Error fetching detailed contract line mappings for contract ${contractId}:`, error);
    const expected = contractLineMappingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Associate a contract line with a contract.
 * After migration 20251028090000, data is stored directly in contract_lines/contract_template_lines.
 */
export const addContractLine = withAuth(async (
  user,
  { tenant },
  contractId: string,
  contractLineId: string,
  customRate?: number,
  divergentFrequencyResolution?: DivergentFrequencyResolution,
): Promise<IContractLineMapping | ContractLineMappingActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      if (!await hasPermission(user, 'billing', 'create', trx)) {
        throw new ContractLineMappingDomainError('Permission denied: Cannot add contract lines');
      }

      const template = await isTemplateContract(trx, tenant, contractId);
      if (template) {
        // Count existing template lines for display_order
        const countResult = await tenantScopedTable(trx, tenant, 'contract_template_lines')
          .where({ template_id: contractId })
          .count<{ count: string | number }>('template_line_id as count')
          .first();

        const existingCount =
          countResult?.count != null
            ? typeof countResult.count === 'string'
              ? Number.parseInt(countResult.count, 10)
              : Number(countResult.count)
            : 0;
        const displayOrder = existingCount;

        // Create template line snapshot (this inserts/updates contract_template_lines)
        await ensureTemplateLineSnapshot(trx, tenant, contractId, contractLineId, customRate);

        // Update the display_order and custom_rate on the template line directly
        await tenantScopedTable(trx, tenant, 'contract_template_lines')
          .where({
            template_line_id: contractLineId,
          })
          .update({
            template_id: contractId,
            display_order: displayOrder,
            custom_rate: customRate ?? null,
            updated_at: trx.fn.now(),
          });

        const row = await tenantScopedTable(trx, tenant, 'contract_template_lines')
          .where({
            template_line_id: contractLineId,
          })
          .first();
        if (!row) {
          throw new ContractLineMappingDomainError('The selected contract line could not be added. Please refresh and try again.');
        }

        return {
          tenant,
          contract_id: row.template_id,
          contract_line_id: row.template_line_id,
          display_order: row.display_order,
          custom_rate: row.custom_rate,
          created_at: row.created_at,
          cadence_owner: resolveCadenceOwner(row.cadence_owner),
        };
      }

      // The wizard can change the owner while this waits, so lock before any check.
      await lockTenantBilling(trx, tenant);
      await assertContractIsAuthorable(trx, tenant, contractId);
      // Attaching resolves the copied frequency against the destination
      // client's cycle, so authorize that client before the cycle is read.
      await assertContractClientScope(trx, tenant, user, contractId);

      return normalizeContractLineMapping(
        await ContractLineMapping.addContractLine(trx, tenant, contractId, contractLineId, customRate, divergentFrequencyResolution),
      );
    });
  } catch (error) {
    console.error(`Error adding contract line ${contractLineId} to contract ${contractId}:`, error);
    const expected = contractLineMappingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Remove a contract line association.
 * After migration 20251028090000, data is stored directly in contract_lines/contract_template_lines.
 */
export const removeContractLine = withAuth(async (user, { tenant }, contractId: string, contractLineId: string): Promise<void | ContractLineMappingActionError> => {
  try {
    const { knex } = await createTenantKnex();

    await withTransaction(knex, async (trx) => {
      if (!await hasPermission(user, 'billing', 'delete', trx)) {
        throw new ContractLineMappingDomainError('Permission denied: Cannot remove contract lines');
      }

      const template = await isTemplateContract(trx, tenant, contractId);
      if (template) {
        // Unlink by setting template_id to NULL in contract_template_lines
        await tenantScopedTable(trx, tenant, 'contract_template_lines')
          .where({
            template_id: contractId,
            template_line_id: contractLineId,
          })
          .update({
            template_id: null,
            updated_at: trx.fn.now(),
          });
        return;
      }

      await lockTenantBilling(trx, tenant);
      await assertContractIsAuthorable(trx, tenant, contractId);
      await ContractLineMapping.removeContractLine(trx, tenant, contractId, contractLineId);
    });
  } catch (error) {
    console.error(`Error removing contract line ${contractLineId} from contract ${contractId}:`, error);
    const expected = contractLineMappingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Update metadata for a contract line association.
 * After migration 20251028090000, data is stored directly in contract_lines/contract_template_lines.
 */
export const updateContractLineAssociation = withAuth(async (
  user,
  { tenant },
  contractId: string,
  contractLineId: string,
  updateData: Partial<IContractLineMapping>
): Promise<IContractLineMapping | ContractLineMappingActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      await assertContractLineMutationAuthorized(trx, user, tenant, contractId, contractLineId);

      // Prepare data specifically for the database update
      // Use a more generic type to allow assigning null
      const dbUpdateData: { [key: string]: any } = { ...updateData };

      // Convert undefined custom_rate to null for the database update
      if (dbUpdateData.custom_rate === undefined) {
        dbUpdateData.custom_rate = null;
      }
      if (dbUpdateData.custom_rate !== null && (!Number.isFinite(Number(dbUpdateData.custom_rate)) || Number(dbUpdateData.custom_rate) < 0)) {
        throw new ContractLineMappingDomainError('Rate must be zero or greater.');
      }

      // Remove tenant field if present to prevent override
      delete dbUpdateData.tenant;

      const template = await isTemplateContract(trx, tenant, contractId);
      if (template) {
        const existingTemplateLine = await tenantScopedTable(trx, tenant, 'contract_template_lines')
          .where({
            template_id: contractId,
            template_line_id: contractLineId,
          })
          .first(['cadence_owner', 'billing_timing', 'line_type']);
        const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
          lineType: existingTemplateLine?.line_type ?? null,
          cadenceOwner: dbUpdateData.cadence_owner,
          fallbackCadenceOwner: existingTemplateLine?.cadence_owner ?? DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
          billingTiming: dbUpdateData.billing_timing,
          fallbackBillingTiming: existingTemplateLine?.billing_timing,
        });

        // Update contract_template_lines directly (mapping data now inlined)
        await tenantScopedTable(trx, tenant, 'contract_template_lines')
          .where({
            template_id: contractId,
            template_line_id: contractLineId,
          })
          .update({
            custom_rate: dbUpdateData.custom_rate ?? null,
            billing_timing: recurringAuthoringPolicy.billingTiming,
            cadence_owner: recurringAuthoringPolicy.cadenceOwner,
            updated_at: trx.fn.now(),
          });

        const row = await tenantScopedTable(trx, tenant, 'contract_template_lines')
          .where({
            template_id: contractId,
            template_line_id: contractLineId,
          })
          .first();
        if (!row) {
          throw new ContractLineMappingDomainError('The selected contract line is no longer attached to this contract. Please refresh and try again.');
        }

        return {
          tenant,
          contract_id: row.template_id,
          contract_line_id: row.template_line_id,
          display_order: row.display_order,
          custom_rate: row.custom_rate,
          created_at: row.created_at,
          billing_timing: row.billing_timing,
          cadence_owner: resolveCadenceOwner(row.cadence_owner),
        };
      }

      await assertContractIsAuthorable(trx, tenant, contractId);
      // Same calendar read as the attachment above: the authoring policy here
      // compares the requested frequency with the owning client's cycle.
      await assertContractClientScope(trx, tenant, user, contractId);

      return normalizeContractLineMapping(
        await ContractLineMapping.updateContractLineAssociation(trx, tenant, contractId, contractLineId, dbUpdateData),
      );
    });
  } catch (error) {
    console.error(`Error updating contract line ${contractLineId} for contract ${contractId}:`, error);
    const expected = contractLineMappingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Determine whether a contract line is already associated with a contract.
 */
export const isContractLineAttached = withAuth(async (user, { tenant }, contractId: string, contractLineId: string): Promise<boolean | ContractLineMappingActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx) => {
      if (!await hasPermission(user, 'billing', 'read', trx)) {
        throw new ContractLineMappingDomainError('Permission denied: Cannot check contract line associations');
      }

      return await ContractLineMapping.isContractLineAttached(contractId, contractLineId);
    });
  } catch (error) {
    console.error(`Error checking if contract line ${contractLineId} is associated with contract ${contractId}:`, error);
    const expected = contractLineMappingActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
