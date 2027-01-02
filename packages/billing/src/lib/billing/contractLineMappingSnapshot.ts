import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { snapshotContractLinePrepaidBlockToTemplateLine } from '@alga-psa/shared/billingClients/templateClone';
import { assertLiveLineMatchesTemplateCurrency } from '@alga-psa/shared/billingClients/templateAmounts';
import { resolveBillingCycleAlignmentForCompatibility } from '@alga-psa/shared/billingClients/billingCycleAlignmentCompatibility';
import { normalizeRecurringStorageForLineType } from '@alga-psa/shared/billingClients/recurrenceStorageModel';

export class ContractLineMappingDomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractLineMappingDomainError';
  }
}

type TenantScopedKnex = Knex | Knex.Transaction;

function tenantScopedTable(
  conn: TenantScopedKnex,
  tenant: string,
  table: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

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

  for (const config of configs) {
    await tenantScopedTable(knex, tenant, 'contract_template_line_service_configuration')
      .insert({
        tenant,
        config_id: config.config_id,
        template_line_id: contractLineId,
        service_id: config.service_id,
        configuration_type: config.configuration_type,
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
        custom_rate: config.custom_rate ?? null,
        quantity: config.quantity ?? null,
        updated_at: now,
      });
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

    for (const hourly of hourlyConfigs) {
      await tenantScopedTable(knex, tenant, 'contract_template_line_service_hourly_config')
        .insert({
          tenant,
          config_id: hourly.config_id,
          minimum_billable_time: hourly.minimum_billable_time,
          round_up_to_nearest: hourly.round_up_to_nearest,
          enable_overtime: hourly.enable_overtime,
          overtime_rate: hourly.overtime_rate,
          overtime_threshold: hourly.overtime_threshold,
          enable_after_hours_rate: hourly.enable_after_hours_rate,
          after_hours_multiplier: hourly.after_hours_multiplier,
          created_at: hourly.created_at ?? now,
          updated_at: now,
        })
        .onConflict(['tenant', 'config_id'])
        .merge({
          minimum_billable_time: hourly.minimum_billable_time,
          round_up_to_nearest: hourly.round_up_to_nearest,
          enable_overtime: hourly.enable_overtime,
          overtime_rate: hourly.overtime_rate,
          overtime_threshold: hourly.overtime_threshold,
          enable_after_hours_rate: hourly.enable_after_hours_rate,
          after_hours_multiplier: hourly.after_hours_multiplier,
          updated_at: now,
        });
    }

    const usageConfigs = await tenantScopedTable(knex, tenant, 'contract_line_service_usage_config')
      .whereIn('config_id', configIds);

    for (const usage of usageConfigs) {
      await tenantScopedTable(knex, tenant, 'contract_template_line_service_usage_config')
        .insert({
          tenant,
          config_id: usage.config_id,
          unit_of_measure: usage.unit_of_measure,
          enable_tiered_pricing: usage.enable_tiered_pricing,
          created_at: usage.created_at ?? now,
          updated_at: now,
        })
        .onConflict(['tenant', 'config_id'])
        .merge({
          unit_of_measure: usage.unit_of_measure,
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
